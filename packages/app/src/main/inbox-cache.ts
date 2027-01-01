import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { ChangedFile, PrSummary, RepoEntry } from "@gander/shared";
import type { InboxKey, InboxRefresh, InboxRow, InboxSnapshot, InboxSource } from "../inbox.js";
import { getInboxPr, listInboxByCredential, listOpenPrs, enrichInboxChecks, githubApiUrl, InboxGithubPrSchema, type GithubInboxPr, type InboxCredential } from "./github.js";
import type { GitEngine } from "./git.js";
import { inboxContent } from "./inbox-content.js";
import { deriveInboxEntry } from "./inbox-eligibility.js";
import { orderInbox } from "./inbox-order.js";
import { inboxKey, mapWorkers, readInbox, type InboxConnection, type InboxRead } from "./inbox-service.js";

export interface InboxDeps {
  repos(): RepoEntry[];
  connection(repoId: string): InboxConnection;
  withToken: InboxCredential;
  credentialIdentity(): string;
  git: GitEngine;
  cachePath: string;
  changed(snapshot: InboxSnapshot): void;
  now?: () => number;
}

interface CachedCandidateList {
  identity: string;
  keys: InboxKey[];
  github?: Array<[string, GithubFacts]>;
  marks?: Array<[string, CheckMark]>;
  viewer?: string | null;
  repositories?: Record<string, InboxSource>;
}

type GithubFacts = { pr: GithubInboxPr; source: InboxSource; viewer: string; credentialHash: string };
type CheckMark = { headSha: string; credentialHash: string; viewer: string; checks: string | null; listingSequence: number };
const credentialHash = (token: string) => createHash("sha256").update(token).digest("hex");
const headCommit = (pr: GithubInboxPr) => pr.commits.nodes.find(node => node.commit.oid === pr.headRefOid)?.commit;
interface ContentFacts { head: string; base: string; files: ChangedFile[] }

const missing = (): InboxSource => ({ observedAt: null, error: null });
const failed = (source: InboxSource, error: unknown): InboxSource => ({ ...source, error: String(error) });
const fresh = (): InboxSource => ({ observedAt: Date.now(), error: null });

function summary(pr: GithubInboxPr, enriched?: PrSummary): PrSummary {
  const assignee = pr.assignees.nodes[0];
  const author = pr.author;
  const owner = assignee ? { login: assignee.login, name: assignee.name ?? assignee.login, avatarUrl: assignee.avatarUrl, isBot: false }
    : author ? { login: author.login, name: author.login, avatarUrl: null, isBot: author.__typename === "Bot" } : null;
  return {
    githubId: pr.id, number: pr.number, title: pr.title, body: enriched?.body ?? "",
    draft: pr.isDraft, baseRef: pr.baseRefName, headRef: pr.headRefName,
    baseSha: pr.baseRefOid, headSha: pr.headRefOid, stack: enriched?.stack ?? null, owner: enriched?.owner ?? owner,
  };
}

export function createInboxCache(deps: InboxDeps) {
  const now = deps.now ?? Date.now;
  let sequence = 0;
  let identity = "";
  let viewer: string | null = null;
  let rows: InboxRow[] = [];
  let repositories: Record<string, InboxSource> = {};
  let github = new Map<string, GithubFacts>();
  const seenOpen = new Set<string>();
  let reviews = new Map<string, InboxRead>();
  let content = new Map<string, ContentFacts>();
  let lastList = 0;
  let pending: Promise<InboxSnapshot> | null = null;
  let queuedForce: Promise<InboxSnapshot> | null = null;
  const checkMarks = new Map<string, CheckMark>();
  const publishedFacts = new Map<string, GithubFacts>();
  const listeners = new Set<() => void>();
  const backgroundGitWaiters: Array<() => void> = [];
  let backgroundGit = 0;
  async function withBackgroundGit<T>(action: () => Promise<T>): Promise<T> {
    if (backgroundGit >= 2) await new Promise<void>(resolve => backgroundGitWaiters.push(resolve));
    else backgroundGit++;
    try { return await action(); }
    finally {
      const next = backgroundGitWaiters.shift();
      if (next) next();
      else backgroundGit--;
    }
  }
  let candidates: CachedCandidateList | null = null;
  try {
    const parsed = JSON.parse(readFileSync(deps.cachePath, "utf8")) as CachedCandidateList;
    if (typeof parsed.identity === "string" && Array.isArray(parsed.keys)
      && parsed.keys.every(key => typeof key.repoId === "string" && Number.isSafeInteger(key.prNumber))) candidates = parsed;
  } catch { /* A first launch has no saved candidate list. */ }

  function snapshot(): InboxSnapshot {
    return { sequence, viewer, rows, repositories };
  }
  function publish() {
    deps.changed(snapshot());
    for (const listener of listeners) listener();
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  function configIdentity(repos: RepoEntry[]) {
    return createHash("sha256").update(JSON.stringify([githubApiUrl(), deps.credentialIdentity(), repos.map(repo => [repo.repoId, repo.serverId, deps.connection(repo.repoId)])])).digest("hex");
  }
  function reset(next: string) {
    if (identity === next) return;
    identity = next;
    viewer = null;
    rows = [];
    repositories = {};
    github = new Map();
    checkMarks.clear();
    publishedFacts.clear();
    seenOpen.clear();
    reviews = new Map();
    content = new Map();
    lastList = 0;
    if (candidates?.identity === next) {
      for (const [key, value] of candidates.github ?? []) {
        const pr = InboxGithubPrSchema.safeParse(value.pr);
        if (pr.success && pr.data.state === "OPEN" && Number.isFinite(value.source.observedAt) && typeof value.viewer === "string" && typeof value.credentialHash === "string") github.set(key, { pr: { ...pr.data, commits: { nodes: [] } }, source: value.source, viewer: value.viewer, credentialHash: value.credentialHash });
      }
      for (const [key, mark] of Array.isArray(candidates.marks) ? candidates.marks : []) {
        const fact = github.get(key);
        if (fact && mark && (typeof mark.checks === "string" || mark.checks === null)) {
          checkMarks.set(key, { ...mark, listingSequence: 0 });
          if (!markFor(key, fact)) checkMarks.delete(key);
        }
      }
      viewer = candidates.viewer ?? null;
      repositories = candidates.repositories ?? {};
    }
  }

  function saveCandidates() {
    const ready = rows.filter(row => row.needsYou).map(({ repoId, prNumber }) => ({ repoId, prNumber }));
    // A failed source cannot turn a previously confirmed candidate into an empty list.
    const unknown = candidates?.identity === identity ? candidates.keys.filter(key => {
      const row = rows.find(row => inboxKey(row) === inboxKey(key));
      return row && row.needsYou === null;
    }) : [];
    const keys = [...new Map([...ready, ...unknown].map(key => [inboxKey(key), key])).values()];
    const open = [...github].filter(([, value]) => value.pr.state === "OPEN");
    const marks = open.flatMap(([key, fact]) => {
      const mark = markFor(key, fact);
      return mark ? [[key, mark] as [string, CheckMark]] : [];
    });
    candidates = { identity, keys, github: open, marks, viewer, repositories };
    try { writeFileSync(deps.cachePath, JSON.stringify(candidates), { mode: 0o600 }); }
    catch (error) { console.warn("Unable to save inbox candidates", String(error)); }
    return keys;
  }

  async function filesFor(repo: RepoEntry, pr: GithubInboxPr): Promise<ChangedFile[]> {
    const key = inboxKey({ repoId: repo.repoId, prNumber: pr.number });
    const cached = content.get(key);
    if (cached?.head === pr.headRefOid && cached.base === pr.baseRefOid) return cached.files;
    const files = await inboxContent(deps.git, repo.repoId, repo.url, pr);
    return files;
  }

  function classify(pr: GithubInboxPr, account: string, review: InboxRead, files: ChangedFile[]) {
    return deriveInboxEntry({
      state: pr.state, draft: pr.isDraft, headSha: pr.headRefOid, author: pr.author?.login ?? null, viewer: account,
      requestedReviewers: pr.reviewRequests.nodes.flatMap(node => node.requestedReviewer?.login ? [node.requestedReviewer.login] : []),
      review: review.entry, supportsFinish: review.supportsFinish, files,
    });
  }

  function markFor(key: string, fact: GithubFacts): CheckMark | undefined {
    const mark = checkMarks.get(key);
    return mark && mark.headSha === fact.pr.headRefOid && mark.credentialHash === fact.credentialHash && mark.viewer === fact.viewer ? mark : undefined;
  }
  function setMark(key: string, fact: GithubFacts, checks: string | null, tick: number) {
    if ((checkMarks.get(key)?.listingSequence ?? -1) > tick) return;
    checkMarks.set(key, { headSha: fact.pr.headRefOid, credentialHash: fact.credentialHash, viewer: fact.viewer, checks, listingSequence: tick });
  }
  function rowWithCheck(row: InboxRow, facts: Map<string, GithubFacts>): InboxRow {
    const key = inboxKey(row);
    const fact = facts.get(key);
    return { ...row, checks: fact?.pr.headRefOid === row.pr.headSha ? markFor(key, fact)?.checks ?? null : null };
  }

  async function run(kind: InboxRefresh, tick: number): Promise<InboxSnapshot> {
    const repos = deps.repos().map(repo => ({ ...repo }));
    const fingerprint = configIdentity(repos);
    reset(fingerprint);
    const previous = new Map(rows.map(row => [inboxKey(row), row]));
    const nextGit = new Map(github);
    const nextReviews = new Map(reviews);
    const nextContent = new Map(content);
    const nextSources = { ...repositories };
    const nextServiceErrors = new Map<string, string>();
    const seenThisTick = new Set<string>();
    const terminalThisTick = new Set<string>();
    const absentSinceLaunch = new Set<string>();
    let enrichment: Promise<PrSummary[][]> | null = null;
    let checkEnrichment: (() => Promise<void>) | null = null;
    let nextViewer = viewer;
    let listed = false;
    const current = () => tick === sequence && fingerprint === configIdentity(deps.repos());
    function observe(key: string, fact: GithubFacts) {
      // The listing carries raw GitHub checks only long enough to update the mark.
      if (current()) {
        if (!markFor(key, fact)) checkMarks.delete(key);
        const rollup = headCommit(fact.pr)?.statusCheckRollup;
        if (rollup !== undefined) setMark(key, fact, rollup?.state ?? null, tick);
      }
      nextGit.set(key, { ...fact, pr: { ...fact.pr, commits: { nodes: [] } } });
    }
    if (kind === "force" || !lastList || now() - lastList >= (kind === "all" ? 30_000 : 120_000)) {
      listed = true;
      const listing = await listInboxByCredential(repos.map(repo => repo.repoId), deps.withToken);
      const viewers = new Set(Object.values(listing).flatMap(source => "viewer" in source ? [source.viewer] : []));
      nextViewer = viewers.size === 1 ? [...viewers][0]! : null;
      for (const repo of repos) {
        const source = listing[repo.repoId];
        if (!source || "error" in source) {
          const error = source?.error ?? "Missing GitHub response";
          nextSources[repo.repoId] = failed(nextSources[repo.repoId] ?? missing(), error);
          for (const [key, value] of nextGit) {
            if (key.startsWith(repo.repoId + "#") && value.pr.state === "OPEN") nextGit.set(key, { ...value, source: failed(value.source, error) });
          }
          continue;
        }
        nextSources[repo.repoId] = { observedAt: source.observedAt, error: null };
        const sourceHash = credentialHash(source.token);
        const numbers = new Set(source.prs.map(pr => pr.number));
        for (const [key, value] of nextGit) {
          if (key.startsWith(repo.repoId + "#") && !numbers.has(value.pr.number)) {
            if (value.pr.state !== "OPEN") continue;
            // Only PRs observed open in this running session get a final detail read.
            // A successful fresh listing can discard absent metadata from the previous launch.
            if (!seenOpen.has(key)) {
              absentSinceLaunch.add(key);
              nextGit.delete(key);
              nextReviews.delete(key);
              nextContent.delete(key);
              continue;
            }
            try {
              const detail = await getInboxPr(repo.repoId, value.pr.number, source.token);
              observe(key, { pr: detail.pr, source: fresh(), viewer: detail.viewer, credentialHash: sourceHash });
              if (detail.pr.state !== "OPEN") {
                terminalThisTick.add(key);
                nextContent.delete(key);
              }
            } catch (error) {
              nextGit.set(key, { ...value, source: failed(value.source, error) });
            }
          }
        }
        for (const pr of source.prs) {
          const key = inboxKey({ repoId: repo.repoId, prNumber: pr.number });
          observe(key, { pr, source: nextSources[repo.repoId]!, viewer: source.viewer, credentialHash: sourceHash });
          seenThisTick.add(key);
        }
      }
      if (current() && candidates?.identity === identity && absentSinceLaunch.size) {
        // The successful GitHub listing already disproves these old candidate keys.
        // Wake launch selection before waiting for slower review servers.
        candidates = { ...candidates, keys: candidates.keys.filter(key => !absentSinceLaunch.has(inboxKey(key))) };
        for (const listener of listeners) listener();
      }
      // Publish GraphQL and service facts independently of REST owner/stack enrichment.
      checkEnrichment = async () => {
        await Promise.all(repos.map(async repo => {
          const source = listing[repo.repoId];
          if (!source || "error" in source) return;
          const hash = credentialHash(source.token);
          const heads = source.prs.filter(pr => {
            const commit = headCommit(pr);
            if (commit?.statusCheckRollup !== undefined) return false;
            const fact = nextGit.get(inboxKey({ repoId: repo.repoId, prNumber: pr.number }))!;
            const mark = markFor(inboxKey({ repoId: repo.repoId, prNumber: pr.number }), fact);
            return kind === "force" || mark?.checks !== "SUCCESS" || !!(commit?.status?.contexts.length && commit.status.state.toUpperCase() !== "SUCCESS");
          });
          if (!heads.length) return;
          const marks = await enrichInboxChecks(repo.repoId, heads, source.token);
          if (fingerprint !== configIdentity(deps.repos())) return;
          for (const mark of marks) {
            const key = inboxKey({ repoId: repo.repoId, prNumber: mark.prNumber });
            const fact = publishedFacts.get(key);
            if (fact?.pr.headRefOid === mark.headSha && fact.credentialHash === hash && fact.viewer === source.viewer) setMark(key, fact, mark.checks, tick);
          }
          rows = rows.map(row => rowWithCheck(row, publishedFacts));
          saveCandidates();
          publish();
        }));
      };
      enrichment = mapWorkers(repos, 4, async repo => {
        const source = listing[repo.repoId];
        if (!source || "error" in source) return [];
        try { return await listOpenPrs(repo.repoId, source.token, fetch, true); }
        catch (error) {
          console.warn("Could not enrich inbox stack metadata", String(error));
          return [];
        }
      });
    }

    const groups = new Map<string, { connection: InboxConnection; keys: InboxKey[] }>();
    for (const repo of repos) {
      const connection = deps.connection(repo.repoId);
      const id = JSON.stringify([repo.serverId, connection.url, connection.token]);
      const group = groups.get(id) ?? { connection, keys: [] };
      for (const [key, value] of nextGit) {
        if (key.startsWith(repo.repoId + "#") && (value.pr.state === "OPEN" || terminalThisTick.has(key))) group.keys.push({ repoId: repo.repoId, prNumber: value.pr.number });
      }
      groups.set(id, group);
    }
    const requests = repos.flatMap(repo => [...nextGit].filter(([key]) => key.startsWith(repo.repoId + "#")).map(([key, value]) => ({ repo, key, value })));
    async function buildRow({ repo, key, value }: typeof requests[number]): Promise<InboxRow> {
      const previousRow = previous.get(key);
      const read = nextReviews.get(key);
      let files: ChangedFile[] = [];
      let contentSource = value.pr.state !== "OPEN" ? previousRow?.content ?? missing() : missing();
      if (value.pr.state === "OPEN" && read && (read.entry.files.length || read.entry.finish)) {
        try {
          files = await withBackgroundGit(() => filesFor(repo, value.pr));
          nextContent.set(key, { head: value.pr.headRefOid, base: value.pr.baseRefOid, files });
          contentSource = fresh();
        } catch (error) {
          contentSource = failed(previousRow?.content ?? missing(), error);
        }
      }
      const serviceError = nextServiceErrors.get(key);
      const service = { observedAt: read?.observedAt ?? null, error: serviceError ?? null };
      const eligibility = value.pr.state !== "OPEN" ? { needsYou: false, reason: value.pr.state === "MERGED" ? "Merged" as const : "Closed" as const }
        : !read || serviceError || value.source.error || contentSource.error
          ? deriveInboxEntry(null, previousRow && { needsYou: previousRow.needsYou, reason: previousRow.reason })
          : classify(value.pr, value.viewer, read, files);
      const prior = previousRow?.pr;
      const match = prior?.headSha === value.pr.headRefOid ? prior : undefined;
      return {
        repoId: repo.repoId, prNumber: value.pr.number, ...eligibility,
        pr: summary(value.pr, match), updatedAt: value.pr.updatedAt,
        checks: markFor(key, value)?.checks ?? null,
        review: read?.entry ?? null, github: value.source, service, content: contentSource,
        supportsFinish: read?.supportsFinish ?? false,
      };
    }
    const completed = new Map<string, InboxRow>();
    for (const { key, value } of requests) {
      const prior = previous.get(key);
      if (value.pr.state !== "OPEN" && !terminalThisTick.has(key) && prior) completed.set(key, prior);
    }
    const requestByKey = new Map(requests.map(request => [request.key, request]));
    await mapWorkers([...groups.values()], 2, async group => {
      if (!group.keys.length) return;
      try {
        const result = await readInbox(group.connection, group.keys);
        for (const [key, value] of result) nextReviews.set(key, value);
      } catch (error) {
        for (const key of group.keys) nextServiceErrors.set(inboxKey(key), String(error));
      }
      const groupRows = await mapWorkers(group.keys, 2, key => buildRow(requestByKey.get(inboxKey(key))!));
      if (!current()) return;
      for (const row of groupRows) {
        const key = inboxKey(row);
        completed.set(key, rowWithCheck(row, nextGit));
        const fact = nextGit.get(key);
        if (fact) publishedFacts.set(key, fact);
        if (seenThisTick.has(key)) seenOpen.add(key);
      }
      // One slow server cannot hold ready rows from another server off screen.
      rows = orderInbox([...previous.values()].filter(row => nextGit.has(inboxKey(row)) && !completed.has(inboxKey(row))).concat([...completed.values()]).map(row => rowWithCheck(row, publishedFacts)));
      viewer = nextViewer;
      repositories = nextSources;
      publish();
    });
    const nextRows = [...completed.values()];
    if (!current()) return snapshot();
    if (listed) lastList = now();
    for (const key of checkMarks.keys()) if (!nextGit.has(key)) checkMarks.delete(key);
    github = nextGit;
    publishedFacts.clear();
    for (const [key, fact] of nextGit) publishedFacts.set(key, fact);
    reviews = nextReviews;
    content = nextContent;
    viewer = nextViewer;
    repositories = nextSources;
    rows = orderInbox(nextRows.map(row => rowWithCheck(row, github)));
    if (enrichment) void enrichment.then(result => {
      if (!current()) return;
      const enriched = new Map<string, PrSummary>();
      for (const [i, prs] of result.entries()) {
        const repo = repos[i]!;
        for (const pr of prs) enriched.set(inboxKey({ repoId: repo.repoId, prNumber: pr.number }), pr);
      }
      rows = orderInbox(rows.map(row => {
        const pr = enriched.get(inboxKey(row));
        return pr?.headSha === row.pr.headSha ? { ...row, pr: { ...row.pr, owner: pr.owner, body: pr.body, stack: pr.stack } } : row;
      }));
      saveCandidates();
      publish();
    });
    const keys = saveCandidates();
    publish();
    if (checkEnrichment) void checkEnrichment().catch(error => console.warn("Could not enrich inbox checks", String(error)));
    // Prepare only the first three candidates, at most two concurrent Git operations.
    void mapWorkers(keys.slice(0, 3), 2, async key => {
      const repo = repos.find(repo => repo.repoId === key.repoId);
      const pr = github.get(inboxKey(key))?.pr;
      if (!repo || !pr) return;
      try {
        const files = await withBackgroundGit(() => filesFor(repo, pr));
        if (current()) {
          content.set(inboxKey(key), { head: pr.headRefOid, base: pr.baseRefOid, files });
          while (content.size > 40) content.delete(content.keys().next().value!);
        }
      } catch (error) { console.warn("Could not prepare inbox candidate", String(error)); }
    });
    return snapshot();
  }

  function refresh(kind: InboxRefresh = "all"): Promise<InboxSnapshot> {
    if (pending) {
      if (kind !== "force") return pending;
      if (!queuedForce) {
        const next = () => {
          queuedForce = null;
          return refresh("force");
        };
        queuedForce = pending.then(next, next);
      }
      return queuedForce;
    }
    const task = run(kind, ++sequence).finally(() => { if (pending === task) pending = null; });
    pending = task;
    return task;
  }

  async function refreshCurrent(): Promise<InboxSnapshot> {
    let task = refresh("all");
    for (;;) {
      try { await task; }
      catch (error) {
        if (!pending || pending === task) throw error;
      }
      // Writes invalidate the sequence and can start a replacement while a previous
      // list is still in flight. The caller waiting for candidates follows that replacement.
      if (!pending || pending === task) return snapshot();
      task = pending;
    }
  }

  async function verify(key: InboxKey, eligibleOnly: boolean): Promise<{ pr: GithubInboxPr; eligible: boolean } | null> {
    const repos = deps.repos();
    const repo = repos.find(repo => repo.repoId === key.repoId);
    if (!repo) return null;
    const fingerprint = configIdentity(repos);
    const [live, reads] = await Promise.all([deps.withToken(key.repoId, token => getInboxPr(key.repoId, key.prNumber, token)), readInbox(deps.connection(key.repoId), [key])]);
    const review = reads.get(inboxKey(key));
    if (!review || live.pr.state !== "OPEN") return null;
    const files = await filesFor(repo, live.pr);
    if (fingerprint !== configIdentity(deps.repos())) return null;
    const eligible = classify(live.pr, live.viewer, review, files).needsYou === true;
    if (eligibleOnly && !eligible) return null;
    return { pr: live.pr, eligible };
  }

  async function candidateKeys(scope?: string): Promise<InboxKey[]> {
    const fingerprint = configIdentity(deps.repos());
    const cached = candidates?.identity === fingerprint ? candidates.keys : [];
    const live = identity === fingerprint ? rows.filter(row => row.needsYou).map(({ repoId, prNumber }) => ({ repoId, prNumber })) : [];
    const unique = new Map([...cached, ...live].map(key => [inboxKey(key), key]));
    return [...unique.values()].filter(key => !scope || key.repoId === scope);
  }

  function invalidate() {
    sequence++;
    pending = null;
  }
  function applyEntry(entry: import("@gander/shared").InboxEntry) {
    invalidate();
    const key = inboxKey(entry);
    const row = rows.find(row => inboxKey(row) === key);
    if (!row) return;
    const read = { entry, supportsFinish: true, observedAt: Date.now() };
    reviews.set(key, read);
    const facts = github.get(key);
    const files = content.get(key)?.files;
    const eligibility = facts && files ? classify(facts.pr, facts.viewer, read, files) : entry.finish ? { needsYou: false, reason: "Reviewed" as const } : { needsYou: row.needsYou, reason: row.reason };
    rows = orderInbox(rows.map(current => inboxKey(current) === key
      ? { ...current, ...eligibility, review: entry, service: fresh() }
      : current));
    saveCandidates();
    publish();
  }
  return { snapshot, refresh, refreshCurrent, verify, candidateKeys, invalidate, applyEntry, subscribe };
}
