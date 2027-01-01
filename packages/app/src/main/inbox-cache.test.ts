import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../../../service/src/server.js";
import { openStorage } from "../../../service/src/storage.js";
import { GithubServer, type PullRequestFixture } from "../../e2e/fixtures/github-server.js";
import { makeFixtureRepo, type FixtureRepo } from "./fixtures.js";
import { createGitEngine } from "./git.js";
import { createInboxCache, type InboxDeps } from "./inbox-cache.js";
import { Inbox } from "./inbox.js";
import { createReviewer } from "./review.js";
import { createServiceClient } from "./service-client.js";
import { getInboxPr, getPullRequest, listInboxPrs, listOpenPrs } from "./github.js";
import type { RepoEntry } from "@gander/shared";

let github: GithubServer;
let fixture: FixtureRepo;
let baseSha: string;
let headSha: string;
beforeAll(async () => {
  // All cases read this immutable source repo through independent clones. Sharing the
  // source avoids competing Git init/commit subprocesses on the Windows CI worker.
  fixture = await makeFixtureRepo();
  baseSha = await fixture.git(["rev-parse", "main"]);
  headSha = await fixture.git(["rev-parse", "refs/pull/1/head"]);
});
const previousUrl = process.env.GANDER_GITHUB_API_URL;
const close: Array<() => Promise<unknown>> = [];
beforeEach(async () => {
  github = await GithubServer.start();
  process.env.GANDER_GITHUB_API_URL = github.url;
  close.push(() => github.close());
});
afterEach(async () => {
  await Promise.allSettled(close.splice(0).map(action => action()));
  if (previousUrl === undefined) delete process.env.GANDER_GITHUB_API_URL;
  else process.env.GANDER_GITHUB_API_URL = previousUrl;
});

async function integration(version = "0.11.2", firstGate?: () => Promise<void>) {
  let elapsed = 0;
  const root = mkdtempSync(join(tmpdir(), "gander-inbox-"));
  const pr: PullRequestFixture = { number: 1, title: "First", baseSha, headSha, requestedReviewers: ["e2e-reviewer"] };
  const repositories: RepoEntry[] = ["example/first", "example/second"].map((repoId, index) => ({
    repoId, serverId: String(index), url: fixture.dir, localPath: fixture.dir,
  }));
  const services = await Promise.all(repositories.map(async repo => {
    const storage = openStorage(join(root, repo.serverId + ".db"));
    const server = buildServer({ storage, token: "t", version });
    const reads: Array<{ method: string; url: string; body: unknown }> = [];
    server.addHook("preHandler", async request => {
      reads.push({ method: request.method, url: request.url, body: request.body });
      if (repo.serverId === "0" && request.url === "/api/inbox") await firstGate?.();
    });
    const url = await server.listen({ host: "127.0.0.1", port: 0 });
    close.push(async () => { await server.close(); storage.close(); });
    github.register(repo.repoId, [pr]);
    return { storage, server, reads, url };
  }));
  const deps: InboxDeps = {
    repos: () => repositories,
    connection: repoId => ({ url: services[repositories.findIndex(repo => repo.repoId === repoId)]!.url, token: "t" }),
    withToken: (_repoId, operation) => operation(github.token), credentialIdentity: () => github.token, git: createGitEngine(join(root, "clones")),
    cachePath: join(root, "candidates.json"), changed: () => {}, now: () => Date.now() + elapsed,
  };
  const cache = createInboxCache(deps);
  return { cache, deps, repositories, services, pr, fixture, advancePoll: () => { elapsed += 120_001; } };
}

function inboxWithRealReviewers(deps: InboxDeps): Inbox {
  const reviewers = new Map(deps.repos().map(repo => [
    repo.repoId, createReviewer({
      git: deps.git, service: createServiceClient(() => deps.connection(repo.repoId)),
      listPrs: async repoId => listOpenPrs(repoId, github.token),
      getPr: async (repoId, prNumber) => getPullRequest(repoId, prNumber, github.token),
      enqueueFilesViewed: () => {}, repoUrl: () => repo.url, machine: "test",
    }),
  ]));
  return new Inbox({ ...deps, open: (key, revision, prepared) => reviewers.get(key.repoId)!.openVerifiedPr(key.repoId, key.prNumber, revision, prepared) });
}

describe("cross-project inbox integration", () => {
  it.each(["0.11.2", "0.11.3"])("reads only repositories assigned to each service (%s) and prepares without writes", async version => {
    const { cache, repositories, services } = await integration(version);
    const snapshot = await cache.refresh();
    expect(snapshot.rows.map(row => row.needsYou)).toEqual([true, true]);
    for (const [i, service] of services.entries()) {
      const repo = repositories[i]!;
      if (version === "0.11.3") {
        const batches = service.reads.filter(request => request.url === "/api/inbox");
        expect(batches).toHaveLength(1);
        expect(batches[0]?.body).toEqual({ repositories: [{ repoId: repo.repoId, prNumbers: [1] }] });
      } else {
        const paths = service.reads.filter(request => request.url.startsWith("/api/reviews")).map(request => decodeURIComponent(request.url));
        expect(paths.sort()).toEqual([`/api/reviews/${repo.repoId}/1`, `/api/reviews/${repo.repoId}/1/notes`].sort());
      }
      expect(await cache.verify({ repoId: repo.repoId, prNumber: 1 }, true)).not.toBeNull();
      expect(service.storage.getPrContext(repo.repoId, 1)).toBeNull();
      expect(service.storage.listReviews(repo.repoId)).toEqual([]);
      expect(service.reads.filter(request => request.method !== "GET" && request.url !== "/api/inbox")).toEqual([]);
    }
  });

  it("shares in-flight preparation across invalidation and opens with live authored state without reading the blobs again", async () => {
    const { deps, repositories, services } = await integration("0.11.3");
    const repo = repositories[0]!;
    const original = deps.git;
    let reads = 0;
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    deps.git = {
      ...original,
      async showFile(clone, rev, path) {
        if (clone.endsWith("example__first.git")) {
          reads++;
          if (reads === 1) { enter(); await held; }
        }
        return original.showFile(clone, rev, path);
      },
    };
    const cache = createInboxCache(deps);
    const key = { repoId: repo.repoId, prNumber: 1 };
    await cache.refresh();
    await entered;
    cache.invalidate();
    const verifying = cache.verify(key, true);
    release();
    const verified = await verifying;
    expect(verified?.prepared?.files).toHaveLength(2);
    expect(reads).toBe(4);
    const file = verified!.prepared!.files.find(file => file.path === "a.rb")!;
    // The prepared diff contains no service state. A new checkoff after preparation
    // must still be read live when the review opens.
    services[0]!.storage.putFileState(repo.repoId, 1, { path: file.path, checked: true,
      baseHash: file.baseHash, headHash: file.headHash, baseContent: file.baseContent,
      headContent: file.headContent, machine: "other-machine" });
    const reviewer = createReviewer({
      git: deps.git, service: createServiceClient(() => deps.connection(repo.repoId)),
      listPrs: async repoId => listOpenPrs(repoId, github.token),
      getPr: async (repoId, number) => getPullRequest(repoId, number, github.token),
      enqueueFilesViewed: () => {}, repoUrl: () => repo.url, machine: "test",
    });
    const view = await reviewer.openVerifiedPr(repo.repoId, 1, { headSha, baseSha }, verified!.prepared);
    expect(view.files.find(candidate => candidate.path === file.path)?.checked).toBe(true);
    expect(reads).toBe(4);
    expect((await cache.verify(key, true))?.prepared).toBe(verified!.prepared);
    expect(reads).toBe(4);
  });

  it("keeps the last row and its age when one assigned service fails", async () => {
    const { cache, services } = await integration();
    const first = await cache.refresh();
    await services[0]!.server.close();
    const next = await cache.refresh("service");
    expect(next.rows.map(row => row.needsYou)).toEqual([true, true]);
    expect(next.rows[0]?.service.observedAt).toBe(first.rows[0]?.service.observedAt);
    expect(next.rows[0]?.service.error).toBeTruthy();
    expect(next.rows[1]?.service.error).toBeNull();
  });

  it("publishes the available server before a slow server answers", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { cache, repositories } = await integration("0.11.3", () => gate);
    let completed = false;
    const firstRow = new Promise<void>(resolve => {
      cache.subscribe(() => {
        if (cache.snapshot().rows.some(row => row.repoId === repositories[1]!.repoId && row.needsYou)) resolve();
      });
    });
    const pending = cache.refresh().finally(() => { completed = true; });
    try {
      await firstRow;
      expect(completed).toBe(false);
      expect(cache.snapshot().rows.map(row => row.repoId)).toEqual([repositories[1]!.repoId]);
    } finally { release(); await pending; }
    expect(cache.snapshot().rows).toHaveLength(2);
  });

  it("retains cached GitHub facts and age when one repository's list fails", async () => {
    const { cache, repositories, advancePoll } = await integration();
    const first = await cache.refresh();
    const repoId = repositories[0]!.repoId;
    github.unavailableRepositories.add(repoId);
    advancePoll();
    const next = await cache.refresh();
    const retained = next.rows.find(row => row.repoId === repoId);
    expect(retained?.needsYou).toBe(true);
    expect(retained?.github.observedAt).toBe(first.rows.find(row => row.repoId === repoId)?.github.observedAt);
    expect(retained?.github.error).toBeTruthy();
    expect(next.rows.find(row => row.repoId !== repoId)?.github.error).toBeNull();
  });

  it("uses conditional REST enrichment and retains matching-head metadata on 304", async () => {
    const { repositories } = await integration();
    const repo = repositories[0]!;
    const first = await listOpenPrs(repo.repoId, github.token, fetch, true);
    const second = await listOpenPrs(repo.repoId, github.token, fetch, true);
    expect(second).toEqual(first);
    expect(github.conditionalListRequests).toBe(1);
  });

  it("never lets a late list replace a newer tick", async () => {
    const { cache, pr, repositories } = await integration();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    github.beforeInboxList = async () => { entered(); await gate; };
    const stale = cache.refresh();
    await started;
    github.beforeInboxList = undefined;
    github.updatePullRequest(repositories[0]!.repoId, { ...pr, title: "Newer", draft: true });
    cache.invalidate();
    try {
      const current = await cache.refresh();
      expect(current.rows.find(row => row.repoId === repositories[0]!.repoId)?.pr.title).toBe("Newer");
      expect(current.rows.find(row => row.repoId === repositories[0]!.repoId)?.needsYou).toBe(false);
    } finally { release(); await stale; }
    expect(cache.snapshot().rows.find(row => row.repoId === repositories[0]!.repoId)?.pr.title).toBe("Newer");
  });

  it("drops 50 pull requests merged between launches without individual detail requests", async () => {
    const { cache, deps, pr, repositories } = await integration("0.11.3");
    const repoId = repositories[0]!.repoId;
    const open = Array.from({ length: 50 }, (_, index) => ({ ...pr, number: index + 1, requestedReviewers: [] }));
    github.register(repoId, open);
    await cache.refresh();
    const savedOpen = JSON.parse(readFileSync(deps.cachePath, "utf8")) as { github: Array<[string, unknown]> };
    expect(savedOpen.github.filter(([key]) => key.startsWith(repoId + "#"))).toHaveLength(50);
    github.register(repoId, open.map(pr => ({ ...pr, closedAs: "merged" })));
    const priorDetails = github.inboxCandidateRequests;
    const restarted = createInboxCache(deps);
    const result = await restarted.refresh();
    expect(github.inboxCandidateRequests).toBe(priorDetails);
    expect(result.rows.filter(row => row.repoId === repoId)).toEqual([]);
    const saved = JSON.parse(readFileSync(deps.cachePath, "utf8")) as { github: Array<[string, unknown]> };
    expect(saved.github.filter(([key]) => key.startsWith(repoId + "#"))).toEqual([]);
  });

  it("retains a merged row in the running session, reads its terminal state once, and never saves it", async () => {
    const { cache, deps, pr, repositories, advancePoll, services } = await integration("0.11.3");
    const repoId = repositories[0]!.repoId;
    await cache.refresh();
    github.updatePullRequest(repoId, { ...pr, closedAs: "merged" });
    advancePoll();
    const closed = await cache.refresh();
    expect(closed.rows.find(row => row.repoId === repoId)?.reason).toBe("Merged");
    expect(github.inboxCandidateRequests).toBe(1);
    const previousReads = services[0]!.reads.length;
    advancePoll();
    expect((await cache.refresh()).rows.find(row => row.repoId === repoId)?.reason).toBe("Merged");
    expect(github.inboxCandidateRequests).toBe(1);
    expect(services[0]!.reads).toHaveLength(previousReads);
    const saved = JSON.parse(readFileSync(deps.cachePath, "utf8")) as { github: Array<[string, unknown]> };
    expect(saved.github.some(([key]) => key === repoId + "#1")).toBe(false);
  });

  it("continues candidate selection when a checkoff write supersedes a slow initial listing", async () => {
    const { deps, pr, repositories, services, fixture } = await integration("0.11.3");
    const summary = { githubId: "PR_fixture", number: 1, title: pr.title, body: "", draft: false,
      baseRef: "main", headRef: "feature", baseSha: pr.baseSha, headSha: pr.headSha, owner: null, stack: null };
    const reviewer = createReviewer({
      git: deps.git, service: createServiceClient(() => deps.connection(repositories[0]!.repoId)),
      listPrs: async () => [summary], getPr: async () => ({ pr: summary }),
      enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "test",
    });
    const inbox = new Inbox({ ...deps, open: (key, revision, prepared) => reviewer.openVerifiedPr(key.repoId, key.prNumber, revision, prepared) });
    let beginOld!: () => void;
    let releaseOld!: () => void;
    let beginNew!: () => void;
    let releaseNew!: () => void;
    const oldEntered = new Promise<void>(resolve => { beginOld = resolve; });
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
    const newEntered = new Promise<void>(resolve => { beginNew = resolve; });
    const newGate = new Promise<void>(resolve => { releaseNew = resolve; });
    github.beforeInboxList = async () => { beginOld(); await oldGate; };
    const oldRefresh = inbox.refresh();
    let settled = false;
    const candidate = inbox.openCandidate({ scope: repositories[0]!.repoId }).finally(() => { settled = true; });
    await oldEntered;
    services[0]!.storage.putFileState(repositories[0]!.repoId, 1, { path: "a.rb", checked: false });
    github.beforeInboxList = async () => { beginNew(); await newGate; };
    inbox.invalidate();
    const replacement = inbox.refresh("service");
    try {
      await newEntered;
      releaseOld();
      await oldRefresh;
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(settled).toBe(false);
    } finally { releaseOld(); releaseNew(); }
    await replacement;
    const selected = await candidate;
    expect(selected?.key).toEqual({ repoId: repositories[0]!.repoId, prNumber: 1 });
    expect(selected?.view.files).toHaveLength(2);
  });

  it("skips a candidate that becomes a draft while its verified diff is being prepared", async () => {
    const { deps, pr, repositories } = await integration("0.11.3");
    const first = repositories[0]!;
    const second = repositories[1]!;
    const inbox = inboxWithRealReviewers(deps);
    await inbox.refresh();
    github.beforeDetails = repoId => {
      if (repoId === first.repoId) github.updatePullRequest(first.repoId, { ...pr, draft: true });
    };
    const result = await inbox.openCandidate();
    expect(result?.key).toEqual({ repoId: second.repoId, prNumber: 1 });
    expect(result?.view.pr.draft).toBe(false);
  });

  it("opens a draft when the reviewer selects it explicitly", async () => {
    const { deps, pr, repositories } = await integration("0.11.3");
    const repo = repositories[0]!;
    github.updatePullRequest(repo.repoId, { ...pr, draft: true });
    const inbox = inboxWithRealReviewers(deps);
    const view = await inbox.openPr({ repoId: repo.repoId, prNumber: 1 });
    expect(view.pr.draft).toBe(true);
    expect(view.files).toHaveLength(2);
  });

  it("paginates repositories and requests, retaining independent successful repository results", async () => {
    const { pr } = await integration();
    github.register("example/many", Array.from({ length: 101 }, (_, i) => ({
      ...pr, number: i + 1, requestedReviewers: i === 100 ? [...Array.from({ length: 20 }, (_, j) => "other" + j), "e2e-reviewer"] : [],
    })));
    github.unavailableRepositories.add("example/first");
    const listing = await listInboxPrs(["example/first", "example/many"], github.token);
    expect(listing.repositories["example/first"]).toHaveProperty("error");
    const many = listing.repositories["example/many"];
    expect(many && "prs" in many && many.prs.length).toBe(101);
    if (many && "prs" in many) expect(many.prs.at(-1)?.reviewRequests.nodes.at(-1)?.requestedReviewer?.login).toBe("e2e-reviewer");
    const targeted = await getInboxPr("example/many", 101, github.token);
    expect(targeted.pr.reviewRequests.nodes).toHaveLength(21);
  });
});


it.each([
  { name: "joins", before: undefined, after: { id: 14, size: 2, position: 1 } },
  { name: "moves", before: { id: 14, size: 2, position: 1 }, after: { id: 14, size: 2, position: 2 } },
  { name: "leaves", before: { id: 14, size: 2, position: 1 }, after: undefined },
])("records live stack membership when a listed PR $name a stack", async ({ before, after }) => {
  const { deps, repositories, services, pr } = await integration("0.11.3");
  const repo = repositories[0]!;
  github.updatePullRequest(repo.repoId, { ...pr, stack: before });
  const reviewer = createReviewer({
    git: deps.git, service: createServiceClient(() => deps.connection(repo.repoId)),
    listPrs: async repoId => listOpenPrs(repoId, github.token),
    getPr: async (repoId, number) => getPullRequest(repoId, number, github.token),
    enqueueFilesViewed: () => {}, repoUrl: () => repo.url, machine: "test",
  });
  const inbox = new Inbox({ ...deps, open: (key, revision, prepared, summary, _viewer, siblings) => reviewer.openVerifiedPr(key.repoId, key.prNumber, revision, prepared, summary, siblings) });
  await inbox.refresh();
  await new Promise(resolve => setTimeout(resolve, 50));
  await reviewer.listPrsWithProgress(repo.repoId);
  github.updatePullRequest(repo.repoId, { ...pr, stack: after });
  const view = await inbox.openPr({ repoId: repo.repoId, prNumber: 1 });
  expect(view.pr.stack).toEqual(after ?? null);
  expect(services[0]!.storage.getPrContext(repo.repoId, 1)).toMatchObject({ stackId: after?.id ?? null, stackSize: after?.size ?? null, stackPosition: after?.position ?? null });
});
