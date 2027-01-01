import { finishTrace } from "./finish-trace.js";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { ChangedFile, PrSummary, PrView, RepoEntry } from "@gander/shared";
import type { InboxKey, InboxRefresh, InboxRow, InboxSnapshot, InboxSource } from "../inbox.js";
import { getInboxPr, getPullRequest, getGithubAccount, listInboxByCredential, listOpenPrs, enrichInboxChecks, githubApiUrl, InboxGithubPrSchema, type GithubInboxPr, type InboxCredential } from "./github.js";
import type { ServiceClient } from "./service-client.js";
import type { GitEngine } from "./git.js";
import { inboxContent, type InboxRevision, type PreparedInboxContent } from "./inbox-content.js";
import { deriveInboxEntry } from "./inbox-eligibility.js";
import { orderInbox } from "./inbox-order.js";
import { inboxKey, mapWorkers, readInbox, type InboxConnection, type InboxRead } from "./inbox-service.js";

export interface InboxDeps {
  repos(): RepoEntry[];
  connection(repoId: string): InboxConnection;
  serviceClient?(repoId: string): ServiceClient;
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
  rows?: InboxRow[];
}

type GithubFacts = { pr: GithubInboxPr; source: InboxSource; viewer: string; credentialHash: string };
type CheckMark = { headSha: string; credentialHash: string; viewer: string; checks: string | null; listingSequence: number };
const credentialHash = (token: string) => createHash("sha256").update(token).digest("hex");
const headCommit = (pr: GithubInboxPr) => pr.commits.nodes.find(node => node.commit.oid === pr.headRefOid)?.commit;
type FileIdentity = Pick<ChangedFile, "path" | "baseHash" | "headHash">;
interface ContentFacts { head: string; base: string; files: FileIdentity[] }

const missing = (): InboxSource => ({ observedAt: null, error: null });
const failed = (source: InboxSource, error: unknown): InboxSource => ({ ...source, error: String(error) });
const fresh = (): InboxSource => ({ observedAt: Date.now(), error: null });

function summary(pr: GithubInboxPr, enriched?: PrSummary): PrSummary {
  const assignee = pr.assignees.nodes[0];
  const author = pr.author;
  const owner = assignee ? { login: assignee.login, name: assignee.name ?? assignee.login, avatarUrl: assignee.avatarUrl, isBot: false }
    : author ? { login: author.login, name: author.name ?? author.login, avatarUrl: author.avatarUrl || null, isBot: author.__typename === "Bot" } : null;
  return {
    githubId: pr.id, number: pr.number, title: pr.title, body: pr.body ?? enriched?.body ?? "",
    draft: pr.isDraft, baseRef: pr.baseRefName, headRef: pr.headRefName,
    baseSha: pr.baseRefOid, headSha: pr.headRefOid, stack: enriched?.stack ?? null, owner,
  };
}

export function createInboxCache(deps: InboxDeps) {
  const now = deps.now ?? Date.now;
  let sequence = 0;
  let identity = "";
  let viewer: string | null = null;
  let rows: InboxRow[] = [];
  let repositories: Record<string, InboxSource> = {};
  let liveRepositories: Record<string, number> = {};
  let github = new Map<string, GithubFacts>();
  const enrichmentByKey = new Map<string, PrSummary>();
  const enrichmentRequests = new Map<string, Promise<PrSummary[]>>();
  const legacyFinished = new Map<string, { headSha: string; baseSha: string }>();
  const seenOpen = new Set<string>();
  let reviews = new Map<string, InboxRead>();
  let content = new Map<string, ContentFacts>();
  // The publication generation belongs to mutable inbox facts. Immutable Git content
  // survives service invalidations, and a foreground open shares any preparation in flight.
  const prepared = new Map<string, PreparedInboxContent>();
  const preparing = new Map<string, Promise<PreparedInboxContent>>();
  const oversized = new Set<string>();
  const preparedBytes = (value: PreparedInboxContent) => value.files.reduce((total, file) => total + 2 * ((file.headContent?.length ?? 0) + (file.baseContent?.length ?? 0)), 0);
  const preparedBudget = 80 * 1024 * 1024;
  let preparationGeneration = 0;
  let activePreparation: { scope?: string; after?: InboxKey } = {};
  let lastList = 0;
  let pending: Promise<InboxSnapshot> | null = null;
  let refreshing = false;
  let queuedForce: Promise<InboxSnapshot> | null = null;
  const checkMarks = new Map<string, CheckMark>();
  const publishedFacts = new Map<string, GithubFacts>();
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
    return { sequence, viewer, rows, repositories, liveRepositories, refreshing };
  }
  function publish() {
    deps.changed(snapshot());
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
    liveRepositories = {};
    github = new Map();
    enrichmentByKey.clear();
    legacyFinished.clear();
    checkMarks.clear();
    publishedFacts.clear();
    seenOpen.clear();
    reviews = new Map();
    content = new Map();
    preparationGeneration++;
    prepared.clear();
    preparing.clear();
    oversized.clear();
    activePreparation = {};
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
      if (Array.isArray(candidates.rows)) {
        rows = candidates.rows.filter(row => row?.pr && github.has(inboxKey(row))).map(row => rowWithCheck({ ...row, review: null }, github));
        for (const row of rows) if (row.reason !== "Refreshing") enrichmentByKey.set(inboxKey(row), row.pr);
      } else {
        // Earlier caches saved the GitHub facts and ordered candidate keys. Restore
        // those rows too, leaving authored reasons unknown until the service answers.
        const ready = new Set(candidates.keys.map(inboxKey));
        rows = [...github].map(([key, fact]) => {
          const { pr, source, viewer } = fact;
          return {
            repoId: key.slice(0, key.lastIndexOf("#")), prNumber: pr.number, viewer,
            pr: summary(pr), updatedAt: pr.updatedAt, needsYou: ready.has(key), reason: pr.isDraft ? "Draft" : "Refreshing",
            checks: markFor(key, fact)?.checks ?? null,
            review: null, github: source, service: missing(), content: missing(), supportsFinish: false,
          };
        });
        const restored = new Map(rows.map(row => [inboxKey(row), row]));
        rows = candidates.keys.flatMap(key => restored.get(inboxKey(key)) ?? []).concat(orderInbox(rows.filter(row => !ready.has(inboxKey(row)))));
      }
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
    candidates = { identity, keys, github: open, marks, viewer, repositories, rows: rows.filter(row => github.get(inboxKey(row))?.pr.state === "OPEN").map(row => ({ ...row, review: null, checks: null })) };
    try { writeFileSync(deps.cachePath, JSON.stringify(candidates), { mode: 0o600 }); }
    catch (error) { console.warn("Unable to save inbox candidates", String(error)); }
    return keys;
  }

  const preparedKey = (repo: RepoEntry, pr: InboxRevision) => JSON.stringify([repo.repoId, repo.url, pr.headRefOid, pr.baseRefOid]);

  async function filesFor(repo: RepoEntry, pr: InboxRevision, background = false): Promise<PreparedInboxContent> {
    const key = inboxKey({ repoId: repo.repoId, prNumber: pr.number });
    // A commit pair identifies its immutable blobs and merge base irrespective of which
    // pull-request ref supplied those objects. Repo identity still scopes the clone.
    const id = preparedKey(repo, pr);
    const cached = prepared.get(id);
    if (cached) {
      prepared.delete(id);
      prepared.set(id, cached);
      finishTrace("content.hit", key, { files: cached.files.length });
      return cached;
    }
    const inFlight = preparing.get(id);
    if (inFlight) { finishTrace("content.join", key); return inFlight; }
    const generation = preparationGeneration;
    const read = () => inboxContent(deps.git, repo.repoId, repo.url, pr);
    finishTrace("content.miss", key);
    const task = (background ? withBackgroundGit(read) : read()).then(result => {
      if (generation === preparationGeneration) {
        if (preparedBytes(result) > preparedBudget) oversized.add(id);
        else {
          prepared.set(id, result);
          while (prepared.size > 40 || [...prepared.values()].reduce((total, value) => total + preparedBytes(value), 0) > preparedBudget) prepared.delete(prepared.keys().next().value!);
        }
      }
      return result;
    }).finally(() => { if (preparing.get(id) === task) preparing.delete(id); });
    preparing.set(id, task);
    return task;
  }

  function classify(pr: GithubInboxPr, account: string, review: InboxRead, files: readonly FileIdentity[]) {
    const key = inboxKey(review.entry);
    const marker = legacyFinished.get(key);
    if (marker && (marker.headSha !== pr.headRefOid || marker.baseSha !== pr.baseRefOid || review.entry.addressedNoteIds.length)) legacyFinished.delete(key);
    if (!review.supportsFinish && files.length === 0 && legacyFinished.has(key) && pr.state === "OPEN" && !pr.isDraft) return { needsYou: false, reason: "Reviewed" as const };
    return deriveInboxEntry({
      state: pr.state, draft: pr.isDraft, headSha: pr.headRefOid, author: pr.author?.login ?? null, viewer: account,
      requestedReviewers: pr.reviewRequests.nodes.flatMap(node => node.requestedReviewer?.login ? [node.requestedReviewer.login] : []),
      review: review.entry, supportsFinish: review.supportsFinish, files,
    });
  }

  function readStackMetadata(repoId: string, token: string, fresh = false): Promise<PrSummary[]> {
    if (fresh) return listOpenPrs(repoId, token, fetch, true, false);
    const id = JSON.stringify([repoId, token]);
    const pending = enrichmentRequests.get(id);
    if (pending) return pending;
    // GraphQL already has the owner names and body. REST supplies the stack membership.
    const task = listOpenPrs(repoId, token, fetch, true, false).finally(() => enrichmentRequests.delete(id));
    enrichmentRequests.set(id, task);
    return task;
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
    const changedIdentity = identity !== fingerprint;
    reset(fingerprint);
    if (changedIdentity && rows.length) publish();
    // On the first launch there is no saved candidate. Prepare the first repositories alongside
    // the listing; subsequent launches prepare the first remembered candidate.
    if (!lastList && !github.size) {
      for (const repo of repos.slice(0, 2)) void withBackgroundGit(() => deps.git.ensureClone(repo.repoId, repo.url)).catch(error => console.warn("Could not prepare initial repository", String(error)));
    }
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
      }
      // Start the likely first candidates' immutable Git reads while the review
      // servers are answering. Final eligibility still comes from the live join.
      if (current()) {
        const likely = [...nextGit.entries()].filter(([, value]) => value.pr.state === "OPEN" && !value.pr.isDraft)
          .sort(([leftKey, left], [rightKey, right]) => {
            const saved = candidates?.keys ?? [];
            const rank = (key: string, value: GithubFacts) => saved.some(candidate => inboxKey(candidate) === key) ? 0 :
              value.pr.reviewRequests.nodes.some(node => node.requestedReviewer?.login === value.viewer) ? 1 : 2;
            return rank(leftKey, left) - rank(rightKey, right) || left.pr.updatedAt.localeCompare(right.pr.updatedAt);
          }).slice(0, 2);
        for (const [key, value] of likely) {
          const repo = repos.find(repo => key.startsWith(repo.repoId + "#"));
          if (repo) void filesFor(repo, value.pr, true).catch(error => console.warn("Could not prepare inbox preview", String(error)));
        }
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
        try { return await readStackMetadata(repo.repoId, source.token); }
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
          files = (await filesFor(repo, value.pr, true)).files;
          nextContent.set(key, { head: value.pr.headRefOid, base: value.pr.baseRefOid, files: files.map(({ path, baseHash, headHash }) => ({ path, baseHash, headHash })) });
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
      const enriched = enrichmentByKey.get(key);
      const match = enriched?.headSha === value.pr.headRefOid ? enriched : prior?.headSha === value.pr.headRefOid ? prior : undefined;
      return {
        repoId: repo.repoId, prNumber: value.pr.number, ...eligibility,
        viewer: value.viewer,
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
        const result = await readInbox(group.connection, group.keys, undefined, true);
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
    if (listed) {
      lastList = now();
      liveRepositories = Object.fromEntries(Object.entries(nextSources).flatMap(([repoId, source]) =>
        source.error === null && source.observedAt !== null ? [[repoId, source.observedAt]] : []));
    }
    for (const key of checkMarks.keys()) if (!nextGit.has(key)) checkMarks.delete(key);
    github = nextGit;
    publishedFacts.clear();
    for (const [key, fact] of nextGit) publishedFacts.set(key, fact);
    reviews = nextReviews;
    content = nextContent;
    viewer = nextViewer;
    repositories = nextSources;
    rows = orderInbox(nextRows.map(row => rowWithCheck(row, github)));
    if (enrichment) void enrichment.then(async result => {
      // An intervening service-only poll must not discard matching-head REST metadata.
      if (fingerprint !== identity || fingerprint !== configIdentity(deps.repos())) return;
      const enriched = new Map<string, PrSummary>();
      for (const [i, prs] of result.entries()) {
        const repo = repos[i]!;
        for (const pr of prs) enriched.set(inboxKey({ repoId: repo.repoId, prNumber: pr.number }), pr);
      }
      for (const [key, pr] of enriched) enrichmentByKey.set(key, pr);
      rows = orderInbox(rows.map(row => {
        const pr = enriched.get(inboxKey(row));
        return pr?.headSha === row.pr.headSha ? { ...row, pr: { ...row.pr, body: pr.body, stack: pr.stack } } : row;
      }));
      saveCandidates();
      publish();
    }).catch(error => console.warn("Could not apply inbox stack metadata", String(error)));
    // A matching-head metadata update may have arrived during this service read.
    rows = orderInbox(rows.map(row => {
      const pr = enrichmentByKey.get(inboxKey(row));
      return pr?.headSha === row.pr.headSha ? { ...row, pr: { ...row.pr, body: pr.body, stack: pr.stack } } : row;
    }));
    saveCandidates();
    publish();
    if (checkEnrichment) void checkEnrichment().catch(error => console.warn("Could not enrich inbox checks", String(error)));
    // Service writes can replace the publication while these reads are in progress.
    // Preparation is independently bounded and remains useful for the same commit pair.
    void prepareCandidates(activePreparation).catch(error => console.warn("Could not prepare inbox candidates", String(error)));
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
    refreshing = true;
    const task = run(kind, ++sequence).finally(() => { if (pending === task) { pending = null; refreshing = false; publish(); } }).then(() => snapshot());
    pending = task;
    return task;
  }

  async function hydrate(): Promise<InboxSnapshot> {
    reset(configIdentity(deps.repos()));
    return snapshot();
  }

  async function preview(key: InboxKey): Promise<PrView | null> {
    await hydrate();
    const repo = deps.repos().find(repo => repo.repoId === key.repoId);
    const facts = github.get(inboxKey(key));
    if (!repo || !facts || facts.pr.state !== "OPEN") return null;
    const generation = preparationGeneration;
    const prepared = await filesFor(repo, facts.pr);
    if (generation !== preparationGeneration || identity !== configIdentity(deps.repos())) return null;
    const pr = summary(facts.pr, enrichmentByKey.get(inboxKey(key)));
    const saved = reviews.get(inboxKey(key))?.entry.files ?? [];
    const files = prepared.files.map(file => {
      const checkoff = saved.find(checkoff => checkoff.path === file.path);
      const matches = checkoff?.baseHash === file.baseHash && checkoff?.headHash === file.headHash;
      return { ...file, checked: !!checkoff?.checked && matches, changedSince: !!checkoff && !matches, checkoff: checkoff ?? null };
    });
    return { pr, files, notes: [], reviewHeadSha: prepared.headSha, serviceStateFresh: false };
  }

  async function verify(key: InboxKey): Promise<{ summary: PrSummary; closedAs?: "merged" | "closed"; viewer: string; prepared?: PreparedInboxContent; stackPrs?: PrSummary[] } | null> {
    const repos = deps.repos();
    const repo = repos.find(repo => repo.repoId === key.repoId);
    if (!repo) return null;
    const fingerprint = configIdentity(repos);
    finishTrace("verify.live.start", inboxKey(key));
    const row = rows.find(row => inboxKey(row) === inboxKey(key));
    const known = identity === fingerprint ? row?.pr : undefined;
    // REST verifies the explicitly requested review and its current stack membership.
    const detailsRead = deps.withToken(key.repoId, async token => {
      // A rejected credential may be replaced by one belonging to another account.
      // Ask the credential used for this open who it belongs to, alongside the PR read.
      const [details, account, stackPrs] = await Promise.all([
        getPullRequest(key.repoId, key.prNumber, token),
        getGithubAccount(token),
        known?.stack ? readStackMetadata(key.repoId, token, true) : undefined,
      ]);
      // A remembered owner name is display metadata only. Never inherit its stack.
      const display = { ...details.pr, owner: known?.owner?.login === details.pr.owner?.login ? known?.owner ?? null : details.pr.owner };
      const siblings = stackPrs?.some(pr => pr.number === key.prNumber && pr.headSha === display.headSha && pr.stack?.id === display.stack?.id && pr.stack?.position === display.stack?.position && pr.stack?.size === display.stack?.size) ? stackPrs : undefined;
      return { summary: display, viewer: account.login, stackPrs: siblings, closedAs: details.closedAs };
    });
    const [details, reads] = await Promise.all([
      detailsRead,
      readInbox(deps.connection(key.repoId), [key], deps.serviceClient?.(key.repoId)).then(value => ({ value }), error => ({ error })),
    ]);
    finishTrace("verify.live.end", inboxKey(key));
    const { summary: display, closedAs, stackPrs } = details;
    if (fingerprint !== configIdentity(deps.repos())) return null;
    if (closedAs) return { summary: display, closedAs, viewer: details.viewer };
    if ("error" in reads) throw reads.error;
    const review = reads.value.get(inboxKey(key));
    if (!review) return null;
    const prepared = await filesFor(repo, { number: key.prNumber, headRefOid: display.headSha, baseRefOid: display.baseSha, baseRefName: display.baseRef });
    if (fingerprint !== configIdentity(deps.repos())) return null;
    if (row && row.pr.headSha === display.headSha && row.pr.baseSha === display.baseSha &&
      (row.review?.reviewVersion ?? 0) <= review.entry.reviewVersion) {
      reviews.set(inboxKey(key), review);
      // Keep the reopened list stationary; the bulk refresh owns classification.
      rows = rows.map(current => current === row ? { ...row, review: review.entry, supportsFinish: review.supportsFinish } : current);
      publish();
    }
    return { summary: display, viewer: details.viewer, prepared, stackPrs };
  }

  async function prepareReview(key: InboxKey): Promise<void> {
    const repo = deps.repos().find(repo => repo.repoId === key.repoId);
    const pr = github.get(inboxKey(key))?.pr;
    if (!repo || !pr || pr.state !== "OPEN" || oversized.has(preparedKey(repo, pr))) return;
    finishTrace("prepare.start", inboxKey(key));
    const result = await filesFor(repo, pr);
    finishTrace("prepare.end", inboxKey(key), { files: result.files.length });
  }

  async function prepareCandidates(options: { scope?: string; after?: InboxKey }): Promise<void> {
    if (options !== activePreparation) return;
    const generation = preparationGeneration;
    const repos = deps.repos();
    const next = rows.filter(row => !options.after || inboxKey(row) !== inboxKey(options.after)).map(({ repoId, prNumber }) => ({ repoId, prNumber }));
    finishTrace("prepare.batch", options.after ? inboxKey(options.after) : "startup", { keys: next.map(inboxKey), scope: options.scope });
    await mapWorkers(next, 2, async key => {
      if (generation !== preparationGeneration || options !== activePreparation) return;
      const repo = repos.find(repo => repo.repoId === key.repoId);
      const pr = github.get(inboxKey(key))?.pr;
      if (!repo || !pr || pr.state !== "OPEN" || oversized.has(preparedKey(repo, pr))) return;
      try {
        finishTrace("prepare.start", inboxKey(key));
        const result = await filesFor(repo, pr, true);
        finishTrace("prepare.end", inboxKey(key), { files: result.files.length });
      } catch (error) { console.warn("Could not prepare inbox candidate", String(error)); }
    });
  }

  function prepareAfter(scope: string | undefined, after: InboxKey): void {
    activePreparation = { scope, after };
    void prepareCandidates(activePreparation).catch(error => console.warn("Could not prepare inbox candidates", String(error)));
  }

  function invalidate() {
    sequence++;
    pending = null;
    refreshing = false;
  }
  function applyEntry(entry: import("@gander/shared").InboxEntry) {
    invalidate();
    const key = inboxKey(entry);
    const row = rows.find(row => inboxKey(row) === key);
    if (!row) return;
    const read = { entry, supportsFinish: true, observedAt: Date.now() };
    reviews.set(key, read);
    const facts = github.get(key);
    const manifest = content.get(key);
    const repo = deps.repos().find(candidate => candidate.repoId === entry.repoId);
    const ready = facts && repo ? prepared.get(preparedKey(repo, facts.pr)) : undefined;
    const finishMatches = entry.finish?.headSha === row.pr.headSha && entry.finish?.baseSha === row.pr.baseSha;
    const files = ready?.files ?? (manifest && manifest.head === facts?.pr.headRefOid && manifest.base === facts?.pr.baseRefOid ? manifest.files : undefined)
      ?? (finishMatches ? entry.finish?.files : undefined);
    const eligibility = facts && files ? classify(facts.pr, facts.viewer, read, files)
      : finishMatches ? { needsYou: false, reason: "Reviewed" as const } : { needsYou: row.needsYou, reason: row.reason };
    rows = orderInbox(rows.map(current => inboxKey(current) === key
      ? { ...current, ...eligibility, review: entry, service: fresh() }
      : current));
    saveCandidates();
    publish();
  }
  function applyLegacyFinish(key: InboxKey, headSha: string, baseSha: string) {
    const id = inboxKey(key);
    const row = rows.find(candidate => inboxKey(candidate) === id);
    if (!row || row.supportsFinish || row.pr.headSha !== headSha || row.pr.baseSha !== baseSha) return;
    invalidate();
    legacyFinished.set(id, { headSha, baseSha });
    rows = orderInbox(rows.map(current => inboxKey(current) === id ? { ...current, needsYou: false, reason: "Reviewed" } : current));
    publish();
  }
  return { snapshot, hydrate, preview, refresh, verify, prepareAfter, prepareReview, invalidate, applyEntry, applyLegacyFinish };
}
