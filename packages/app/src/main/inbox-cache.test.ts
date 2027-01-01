import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../../../service/src/server.js";
import { openStorage } from "../../../service/src/storage.js";
import { GithubServer, type PullRequestFixture } from "../../e2e/fixtures/github-server.js";
import { makeFixtureRepo, type FixtureRepo } from "./fixtures.js";
import { createGitEngine } from "./git.js";
import { createInboxCache, type InboxDeps } from "./inbox-cache.js";
import { Inbox } from "./inbox.js";
import { inboxContent } from "./inbox-content.js";
import { createReviewer } from "./review.js";
import { createServiceClient } from "./service-client.js";
import { getInboxPr, getPullRequest, listInboxPrs, listOpenPrs, createGithubTokenResolver, enrichInboxChecks } from "./github.js";
import type { RepoEntry } from "@gander/shared";

let github: GithubServer;
let fixture: FixtureRepo;
let fixtureGit: ReturnType<typeof createGitEngine>;
let baseSha: string;
let headSha: string;
beforeAll(async () => {
  // All cases read the same immutable Git objects. Share its clone engine to avoid
  // redundant clone/fetch subprocesses competing with the Windows Git tests.
  fixture = await makeFixtureRepo();
  baseSha = await fixture.git(["rev-parse", "main"]);
  headSha = await fixture.git(["rev-parse", "refs/pull/1/head"]);
  fixtureGit = createGitEngine(join(mkdtempSync(join(tmpdir(), "gander-inbox-")), "clones"));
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

async function integration(version = "0.11.2", firstGate?: () => Promise<void>, repoIds = ["example/first", "example/second"]) {
  let elapsed = 0;
  const root = mkdtempSync(join(tmpdir(), "gander-inbox-"));
  const pr: PullRequestFixture = { number: 1, title: "First", baseSha, headSha, requestedReviewers: ["e2e-reviewer"] };
  const repositories: RepoEntry[] = repoIds.map((repoId, index) => ({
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
    withToken: (_repoId, operation) => operation(github.token), credentialIdentity: () => github.token, git: fixtureGit,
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
  it.each(["0.11.2", "0.11.3", "0.11.4"])("reads only repositories assigned to each service (%s) and prepares without writes", async version => {
    const { cache, repositories, services } = await integration(version);
    const snapshot = await cache.refresh();
    expect(snapshot.rows.map(row => row.label)).toEqual([null, null]);
    for (const [i, service] of services.entries()) {
      const repo = repositories[i]!;
      if (version !== "0.11.2") {
        const batches = service.reads.filter(request => request.url === "/api/inbox");
        expect(batches).toHaveLength(1);
        expect(batches[0]?.body).toEqual({ repositories: [{ repoId: repo.repoId, prNumbers: [1] }] });
      } else {
        const paths = service.reads.filter(request => request.url.startsWith("/api/reviews")).map(request => decodeURIComponent(request.url));
        expect(paths.sort()).toEqual([`/api/reviews/${repo.repoId}/1`, `/api/reviews/${repo.repoId}/1/notes`].sort());
      }
      expect(await cache.verify({ repoId: repo.repoId, prNumber: 1 })).not.toBeNull();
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
    const verifying = cache.verify(key);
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
    expect((await cache.verify(key))?.prepared).toBe(verified!.prepared);
    expect(reads).toBe(4);
  });

  it.each(["0.11.2", "0.11.4"])("uses the server's Finish capability when every file is checked (%s)", async version => {
    const { cache, deps, repositories, services } = await integration(version);
    const repo = repositories[0]!;
    const { pr } = await getInboxPr(repo.repoId, 1, github.token);
    const files = await inboxContent(deps.git, repo.repoId, repo.url, pr);
    for (const file of files.files) services[0]!.storage.putFileState(repo.repoId, 1, { ...file, checked: true, machine: "fixture" });
    const row = (await cache.refresh()).rows.find(row => row.repoId === repo.repoId);
    expect(row?.supportsFinish).toBe(version === "0.11.4");
    expect(row?.progress).toEqual({ done: 2, total: 2, finished: version !== "0.11.4" });
  });

  it("updates finished progress on open before a list refresh sees the same-head handoff", async () => {
    const { cache, deps, repositories, services } = await integration("0.11.4");
    const repo = repositories[0]!;
    const { pr } = await getInboxPr(repo.repoId, 1, github.token);
    const { files } = await inboxContent(deps.git, repo.repoId, repo.url, pr);
    const storage = services[0]!.storage;
    for (const file of files) storage.putFileState(repo.repoId, 1, { ...file, checked: true, machine: "fixture" });
    const entry = storage.getInbox({ repositories: [{ repoId: repo.repoId, prNumbers: [1] }] }).entries[0]!;
    storage.finishReview(repo.repoId, 1, { expectedReviewVersion: entry.reviewVersion, headSha, baseSha, paths: files.map(file => file.path) });
    const before = await cache.refresh();
    const find = () => cache.snapshot().rows.find(row => row.repoId === repo.repoId)!;
    expect(find().progress.finished).toBe(true);
    storage.putHandoff(repo.repoId, 1, { expectedRevision: 0, headSha, by: "fixture-agent", message: null });
    await cache.verify({ repoId: repo.repoId, prNumber: 1 });
    expect(find().review?.handoffState.revision).toBe(1);
    expect(find().progress).toEqual({ done: files.length, total: files.length, finished: false });
    expect(find().label).toBe(before.rows.find(row => row.repoId === repo.repoId)?.label);
    expect(cache.snapshot().rows.map(row => row.repoId)).toEqual(before.rows.map(row => row.repoId));
  });

  it.each([ { opinions: [] }, { opinions: ["APPROVED"] } ])("a retained check mark clears for an active handoff even if content is unavailable ($opinions)", async ({ opinions }) => {
    const { cache, deps, repositories, services, pr } = await integration("0.11.4");
    const repo = repositories[0]!;
    const gitPr = (await getInboxPr(repo.repoId, 1, github.token)).pr;
    const { files } = await inboxContent(deps.git, repo.repoId, repo.url, gitPr);
    const storage = services[0]!.storage;
    for (const file of files) storage.putFileState(repo.repoId, 1, { ...file, checked: true, machine: "fixture" });
    const key = { repoId: repo.repoId, prNumber: 1 };
    const entry = storage.getInbox({ repositories: [{ repoId: repo.repoId, prNumbers: [1] }] }).entries[0]!;
    storage.finishReview(repo.repoId, 1, { expectedReviewVersion: entry.reviewVersion, headSha, baseSha, paths: files.map(file => file.path) });
    expect((await cache.refresh()).rows.find(row => row.repoId === repo.repoId)?.progress.finished).toBe(true);
    storage.putHandoff(repo.repoId, 1, { expectedRevision: 0, headSha, by: "fixture-agent", message: null });
    github.updatePullRequest(repo.repoId, { ...pr, opinionatedReviews: opinions });
    deps.git = { ...deps.git, async diffFiles() { throw new Error("Content unavailable"); } };
    const restarted = createInboxCache(deps);
    const row = (await restarted.refresh()).rows.find(row => row.repoId === key.repoId)!;
    expect(row.content.error).toContain("Content unavailable");
    expect(row.label).toBe(opinions.length ? "Approved" : "Ready for review");
    expect(row.progress).toEqual({ done: files.length, total: files.length, finished: false });
  });

  it("groups three restricted credentials, uses each viewer, falls back to checks, and refreshes immediately", async () => {
    const repoIds = ["cedar/first", "birch/second", "maple/third"];
    const { deps, pr, advancePoll } = await integration("0.11.3", undefined, repoIds);
    const tokens = new Map(repoIds.map((repoId, index) => [repoId, `fixture-token-${index}`]));
    const viewers = repoIds.map((_, index) => `viewer-${index}`);
    for (const [index, repoId] of repoIds.entries()) {
      const token = tokens.get(repoId)!;
      github.requireToken(repoId, token, viewers[index]);
      github.rollupDeniedTokens.add(token);
      github.register(repoId, Array.from({ length: index === 0 ? 14 : 13 }, (_, number) => ({
        ...pr, number: number + 1, headSha: (index * 100 + number + 10).toString(16).padStart(40, "0"),
        requestedReviewers: [], user: { login: viewers[index]!, name: "Example Reviewer" }, status: "SUCCESS", action: "success",
      })));
    }
    const resolver = createGithubTokenResolver(async (_command, _args, options) => {
      const repoId = options?.env?.GH_REPO ?? "";
      return { stdout: `password=${tokens.get(repoId)}\n`, stderr: "" };
    });
    deps.withToken = (repoId, operation) => resolver.run(repoId, undefined, operation);
    const cache = createInboxCache(deps);
    const started = performance.now();
    const first = await cache.refresh();
    const firstMs = performance.now() - started;
    expect(first.rows).toHaveLength(40);
    await vi.waitFor(() => expect(cache.snapshot().rows.every(row => row.checks === "SUCCESS")).toBe(true));
    expect(github.inboxListRequests).toBe(6);
    expect(github.checkRequests).toBe(40);
    await vi.waitFor(() => expect(cache.snapshot().rows.every(row => row.pr.owner?.name === "Example Reviewer")).toBe(true));
    const firstRequests = github.githubRequests;
    advancePoll();
    const warmStarted = performance.now();
    const warm = await cache.refresh("all");
    expect(warm.rows).toHaveLength(40);
    expect(github.inboxListRequests).toBe(9);
    expect(github.checkRequests).toBe(40);
    await vi.waitFor(() => expect(github.conditionalListRequests).toBe(3));
    console.log(`40 PRs, three owners: initial rows ${firstMs.toFixed(0)} ms, ${firstRequests} total requests; quiet refresh ${(performance.now() - warmStarted).toFixed(0)} ms, ${github.githubRequests - firstRequests} total requests (including asynchronous enrichment)`);
    const down = repoIds[0]!;
    github.unavailableRepositories.add(down);
    advancePoll();
    const next = await cache.refresh("all");
    expect(next.rows).toHaveLength(40);
    expect(next.repositories[down]?.error).toBeTruthy();
    expect(next.repositories[repoIds[1]!]?.error).toBeNull();
    expect(next.repositories[repoIds[2]!]?.error).toBeNull();
    expect(next.rows.find(row => row.repoId === down)?.github.observedAt).toBe(warm.rows.find(row => row.repoId === down)?.github.observedAt);
  });

  it("publishes pull requests before Actions answers and leaves refused or failed checks to the mark", async () => {
    const { deps, pr, repositories } = await integration();
    github.rollupDeniedTokens.add(github.token);
    github.register(repositories[0]!.repoId, [{ ...pr, action: "failure" }]);
    github.register(repositories[1]!.repoId, [{ ...pr, action: "success" }]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    github.beforeActions = async repoId => {
      await gate;
      return repoId === repositories[1]!.repoId ? 403 : undefined;
    };
    const cache = createInboxCache(deps);
    const pending = cache.refresh();
    try {
      await vi.waitFor(() => expect(cache.snapshot().rows).toHaveLength(2));
      expect(cache.snapshot().rows.every(row => row.checks === null && row.github.error === null && row.state === "OPEN")).toBe(true);
    } finally { release(); await pending; }
    await vi.waitFor(() => expect(cache.snapshot().rows.find(row => row.repoId === repositories[0]!.repoId)?.checks).toBe("FAILURE"));
    const refused = repositories[1]!.repoId;
    const detail = await getInboxPr(refused, 1, github.token);
    await enrichInboxChecks(refused, [detail.pr], github.token);
    expect(cache.snapshot().rows.find(row => row.repoId === refused)).toMatchObject({ checks: null, state: "OPEN", github: { error: null } });
  });

  it("does not repeat refused check permissions and keeps a PR whose checks are unavailable", async () => {
    const { deps, pr, repositories } = await integration();
    github.rollupDeniedTokens.add(github.token);
    github.statusDeniedTokens.add(github.token);
    github.actionsDeniedTokens.add(github.token);
    github.register(repositories[0]!.repoId, [{ ...pr, status: "SUCCESS", action: "success" }]);
    const cache = createInboxCache(deps);
    const first = await cache.refresh();
    expect(first.rows).toHaveLength(2);
    expect(first.rows.every(row => row.checks === null && row.github.error === null)).toBe(true);
    expect(github.inboxListRequests).toBe(3);
    await vi.waitFor(() => expect(github.checkRequests).toBe(4));
    await cache.refresh("force");
    for (const repo of repositories) {
      const detail = await getInboxPr(repo.repoId, 1, github.token);
      await enrichInboxChecks(repo.repoId, [detail.pr], github.token);
    }
    expect(github.inboxListRequests).toBe(4);
    expect(github.checkRequests).toBe(4);
  });

  it("keeps the last check mark visible through automatic and forced listings", async () => {
    const repoId = "example/marks";
    const { cache, deps, pr, advancePoll } = await integration("0.11.4", undefined, [repoId]);
    github.rollupDeniedTokens.add(github.token);
    const observations: Array<string | null> = [];
    deps.changed = snapshot => {
      const row = snapshot.rows.find(row => row.repoId === repoId);
      if (row) observations.push(row.checks);
    };
    let headSha = pr.headSha;
    const action = (state: string) => github.register(repoId, [{ ...pr, headSha, requestedReviewers: [], action: state }]);
    action("failure");
    await cache.refresh();
    await vi.waitFor(() => expect(cache.snapshot().rows[0]?.checks).toBe("FAILURE"));

    async function delayedRefresh(kind: "all" | "force", next: string, previous: string | null) {
      let entered!: () => void;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      github.beforeActions = async () => { entered(); await gate; return undefined; };
      observations.length = 0;
      action(next);
      try {
        const first = await cache.refresh(kind);
        await started;
        expect(first.rows[0]?.checks).toBe(previous);
        expect(cache.snapshot().rows[0]?.checks).toBe(previous);
        expect(observations.length).toBeGreaterThan(0);
        expect(observations.every(mark => mark === previous)).toBe(true);
      } finally { release(); }
      await vi.waitFor(() => expect(cache.snapshot().rows[0]?.checks).toBe(next.toUpperCase()));
      if (previous !== null) expect(observations).not.toContain(null);
    }
    advancePoll();
    await delayedRefresh("all", "success", "FAILURE");
    await delayedRefresh("force", "pending", "SUCCESS");
    headSha = "e".repeat(40);
    await delayedRefresh("force", "failure", null);
  });

  it("ignores an older check answer that arrives after a newer listing's answer", async () => {
    const repoId = "example/mark-order";
    const { cache, deps, pr } = await integration("0.11.4", undefined, [repoId]);
    github.rollupDeniedTokens.add(github.token);
    const first = { ...pr, requestedReviewers: [], action: "failure" };
    const second = { ...pr, number: 2, headSha: "d".repeat(40), requestedReviewers: [], action: "success" };
    github.register(repoId, [first, second]);
    let entered!: () => void;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const enteredGate = new Promise<void>(resolve => { entered = resolve; });
    github.beforeActions = async (_repo, sha) => {
      if (sha === second.headSha) { entered(); await gate; }
      return undefined;
    };
    await cache.refresh();
    await enteredGate;
    github.updatePullRequest(repoId, { ...first, action: "pending" });
    github.updatePullRequest(repoId, { ...second, closedAs: "merged" });
    const firstMarks: Array<string | null> = [];
    let olderPublished!: () => void;
    const olderPublication = new Promise<void>(resolve => { olderPublished = resolve; });
    deps.changed = snapshot => {
      firstMarks.push(snapshot.rows.find(row => row.prNumber === 1)?.checks ?? null);
      if (snapshot.rows.find(row => row.prNumber === 2)?.checks === "SUCCESS") olderPublished();
    };
    try {
      await cache.refresh("force");
      await vi.waitFor(() => expect(cache.snapshot().rows.find(row => row.prNumber === 1)?.checks).toBe("PENDING"));
      firstMarks.length = 0;
    } finally { release(); }
    await olderPublication;
    expect(firstMarks).toContain("PENDING");
    expect(firstMarks.every(mark => mark === "PENDING")).toBe(true);
    expect(cache.snapshot().rows.find(row => row.prNumber === 1)?.checks).toBe("PENDING");
  });

  it.each(["head", "sign-in"] as const)("does not let an older answer erase a newer rollup before its %s change publishes", async change => {
    const repoId = "example/new-rollup";
    let serviceGate: Promise<void> | undefined;
    let serviceEntered = () => {};
    const { deps, pr } = await integration("0.11.4", async () => { if (serviceGate) { serviceEntered(); await serviceGate; } }, [repoId]);
    const oldToken = github.token;
    let token = oldToken;
    deps.withToken = (_repo, operation) => operation(token);
    if (change === "head") github.rollupUnavailableTokens.add(oldToken);
    else github.rollupDeniedTokens.add(oldToken);
    github.register(repoId, [{ ...pr, requestedReviewers: [], action: "failure" }]);
    let actionsEntered!: () => void;
    let actionsRelease!: () => void;
    const actionsStarted = new Promise<void>(resolve => { actionsEntered = resolve; });
    const actionsGate = new Promise<void>(resolve => { actionsRelease = resolve; });
    github.beforeActions = async () => { actionsEntered(); await actionsGate; return undefined; };
    const cache = createInboxCache(deps);
    await cache.refresh();
    await actionsStarted;
    await vi.waitFor(() => expect(cache.snapshot().rows[0]?.pr.owner?.name).toBe("Mira Quill"));
    if (change === "head") github.rollupUnavailableTokens.delete(oldToken);
    else { token = "fixture-new-sign-in"; github.requireToken(repoId, token); }
    github.register(repoId, [{ ...pr, requestedReviewers: [], headSha: change === "head" ? "a".repeat(40) : pr.headSha, checks: "SUCCESS", action: "failure" }]);
    let serviceRelease!: () => void;
    const serviceStarted = new Promise<void>(resolve => { serviceEntered = resolve; });
    serviceGate = new Promise<void>(resolve => { serviceRelease = resolve; });
    const newer = cache.refresh("force");
    try {
      await serviceStarted;
      const olderPublished = new Promise<void>(resolve => { deps.changed = () => resolve(); });
      actionsRelease();
      await olderPublished;
    } finally { actionsRelease(); serviceRelease(); await newer; }
    expect(cache.snapshot().rows[0]?.checks).toBe("SUCCESS");
    expect(github.checkRequests).toBe(1);
  });

  it("keeps marks on an incomplete check read but applies definitive and empty answers", async () => {
    const repoId = "example/check-outage";
    const { cache, deps, pr } = await integration("0.11.4", undefined, [repoId]);
    github.rollupDeniedTokens.add(github.token);
    const register = (action?: string, status?: string) => github.register(repoId, [{ ...pr, requestedReviewers: [], action, status }]);
    register("success");
    await cache.refresh();
    await vi.waitFor(() => expect(cache.snapshot().rows[0]?.checks).toBe("SUCCESS"));
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    github.beforeActions = async () => { entered(); await gate; return 502; };
    const observations: Array<string | null> = [];
    deps.changed = snapshot => observations.push(...snapshot.rows.map(row => row.checks));
    try {
      const first = await cache.refresh("force");
      await started;
      expect(first.rows[0]?.checks).toBe("SUCCESS");
      // The service row, final list, and REST metadata publications finish while Actions is held.
      await vi.waitFor(() => expect(observations.length).toBeGreaterThanOrEqual(3));
    } finally { release(); }
    const before = observations.length;
    await vi.waitFor(() => expect(observations.length).toBeGreaterThan(before));
    expect(observations.every(mark => mark === "SUCCESS")).toBe(true);
    github.beforeActions = undefined;
    register("pending");
    await cache.refresh("force");
    await vi.waitFor(() => expect(cache.snapshot().rows[0]?.checks).toBe("PENDING"));
    github.beforeActions = async () => 502;
    register("success", "FAILURE");
    await cache.refresh("force");
    await vi.waitFor(() => expect(cache.snapshot().rows[0]?.checks).toBe("FAILURE"));
    register("success", "PENDING");
    await cache.refresh("force");
    await vi.waitFor(() => expect(cache.snapshot().rows[0]?.checks).toBe("PENDING"));
    github.beforeActions = undefined;
    register();
    await cache.refresh("force");
    await vi.waitFor(() => expect(cache.snapshot().rows[0]?.checks).toBeNull());
  });

  it("rechecks red marks on the same head and rechecks green marks only on force", async () => {
    const repoId = "example/rerun";
    const { cache, pr, advancePoll } = await integration("0.11.4", undefined, [repoId]);
    github.rollupDeniedTokens.add(github.token);
    const action = (state: string) => github.register(repoId, [{ ...pr, requestedReviewers: [], action: state }]);
    async function mark(state: string) {
      await vi.waitFor(() => expect(cache.snapshot().rows[0]?.checks).toBe(state));
    }
    action("failure");
    await cache.refresh();
    await mark("FAILURE");
    expect(github.checkRequests).toBe(1);
    action("pending");
    advancePoll();
    await cache.refresh("all");
    await mark("PENDING");
    expect(github.checkRequests).toBe(2);
    action("success");
    advancePoll();
    await cache.refresh("all");
    await mark("SUCCESS");
    expect(github.checkRequests).toBe(3);
    action("pending");
    advancePoll();
    await cache.refresh("all");
    await mark("SUCCESS");
    expect(github.checkRequests).toBe(3);
    await cache.refresh("force");
    await mark("PENDING");
    expect(github.checkRequests).toBe(4);
    action("success");
    await cache.refresh("force");
    await mark("SUCCESS");
    expect(github.checkRequests).toBe(5);
    github.register(repoId, [{ ...pr, requestedReviewers: [], action: "success", status: "FAILURE" }]);
    advancePoll();
    await cache.refresh("all");
    await mark("FAILURE");
    expect(github.checkRequests).toBe(6);
  });

  it("refreshes an unfinished Action and reads checks for a new head", async () => {
    const repoId = "example/new-head";
    const { cache, pr, advancePoll } = await integration("0.11.4", undefined, [repoId]);
    github.rollupDeniedTokens.add(github.token);
    async function checks(state: string) {
      advancePoll();
      await cache.refresh("all");
      await vi.waitFor(() => expect(cache.snapshot().rows[0]?.checks).toBe(state));
    }
    github.register(repoId, [{ ...pr, requestedReviewers: [], action: "pending" }]);
    await checks("PENDING");
    github.register(repoId, [{ ...pr, requestedReviewers: [], action: "success" }]);
    await checks("SUCCESS");
    await checks("SUCCESS");
    expect(github.checkRequests).toBe(2);
    github.register(repoId, [{ ...pr, requestedReviewers: [], headSha: "b".repeat(40), action: "failure" }]);
    await checks("FAILURE");
    expect(github.checkRequests).toBe(3);
  });

  it("restores saved marks through the first listing after launch", async () => {
    const repoId = "example/restarted";
    const { cache, deps, pr } = await integration("0.11.4", undefined, [repoId]);
    github.rollupDeniedTokens.add(github.token);
    github.register(repoId, [{ ...pr, requestedReviewers: [], action: "pending" }]);
    await cache.refresh();
    await vi.waitFor(() => expect(cache.snapshot().rows[0]?.checks).toBe("PENDING"));
    github.register(repoId, [{ ...pr, requestedReviewers: [], action: "failure" }]);
    await cache.refresh("force");
    await vi.waitFor(() => expect(cache.snapshot().rows[0]?.checks).toBe("FAILURE"));
    let entered!: () => void;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    github.beforeActions = async () => { entered(); await gate; return undefined; };
    github.register(repoId, [{ ...pr, requestedReviewers: [], action: "pending" }]);
    const observations: Array<string | null> = [];
    deps.changed = snapshot => observations.push(...snapshot.rows.map(row => row.checks));
    const restarted = createInboxCache(deps);
    try {
      expect((await restarted.refresh()).rows[0]?.checks).toBe("FAILURE");
      await started;
      expect(observations.every(mark => mark === "FAILURE")).toBe(true);
    } finally { release(); }
    await vi.waitFor(() => expect(restarted.snapshot().rows[0]?.checks).toBe("PENDING"));
    expect(observations).not.toContain(null);
  });

  it("records accessible rollups in the same persisted mark map", async () => {
    const repoId = "example/rollup";
    const { cache, deps, pr } = await integration("0.11.4", undefined, [repoId]);
    github.register(repoId, [{ ...pr, requestedReviewers: [], checks: "SUCCESS" }]);
    expect((await cache.refresh()).rows[0]?.checks).toBe("SUCCESS");
    const saved = JSON.parse(readFileSync(deps.cachePath, "utf8"));
    expect(saved.marks).toEqual([[`${repoId}#1`, expect.objectContaining({ checks: "SUCCESS" })]]);
    expect(saved.github[0][1].pr.commits.nodes).toEqual([]);
    github.register(repoId, [{ ...pr, requestedReviewers: [], checks: "FAILURE" }]);
    expect((await cache.refresh("force")).rows[0]?.checks).toBe("FAILURE");
    expect(github.checkRequests).toBe(0);
  });

  it("keeps one grouped listing for the ordinary gh sign-in", async () => {
    const { deps } = await integration();
    const resolver = createGithubTokenResolver(async (_command, args) => {
      if (args[0] !== "auth") throw new Error("No Git credential");
      return { stdout: github.token };
    });
    deps.withToken = (repoId, operation) => resolver.run(repoId, undefined, operation);
    const cache = createInboxCache(deps);
    expect((await cache.refresh()).rows.every(row => row.state === "OPEN")).toBe(true);
    expect(github.inboxListRequests).toBe(1);
  });

  it("reads a new GitHub list immediately on an explicit refresh", async () => {
    const { cache, repositories, pr } = await integration();
    await cache.refresh();
    github.updatePullRequest(repositories[0]!.repoId, { ...pr, title: "Changed immediately" });
    expect((await cache.refresh("all")).rows.find(row => row.repoId === repositories[0]!.repoId)?.pr.title).toBe(pr.title);
    expect(github.inboxListRequests).toBe(1);
    expect((await cache.refresh("force")).rows.find(row => row.repoId === repositories[0]!.repoId)?.pr.title).toBe("Changed immediately");
    expect(github.inboxListRequests).toBe(2);
    await cache.refresh("service");
    expect(github.inboxListRequests).toBe(2);
  });

  it("coalesces force presses during a listing and throttles automatic all refresh", async () => {
    const { cache } = await integration();
    let entered!: () => void;
    let release!: () => void;
    const firstEntered = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    github.beforeInboxList = async () => { entered(); await gate; };
    const automatic = cache.refresh("all");
    await firstEntered;
    const first = cache.refresh("force");
    const second = cache.refresh("force");
    const third = cache.refresh("force");
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(cache.refresh("all")).toBe(automatic);
    github.beforeInboxList = undefined;
    release();
    await Promise.all([automatic, first, second, third]);
    expect(github.inboxListRequests).toBe(2);
    await cache.refresh("all");
    expect(github.inboxListRequests).toBe(2);
  });

  it("keeps a late check mark across a newer service refresh", async () => {
    let serviceGate: Promise<void> | undefined;
    const { cache, pr, repositories } = await integration("0.11.4", async () => { await serviceGate; });
    github.rollupDeniedTokens.add(github.token);
    const repoId = repositories[0]!.repoId;
    github.register(repoId, [{ ...pr, action: "success" }]);
    let actionsRelease!: () => void;
    const actionsGate = new Promise<void>(resolve => { actionsRelease = resolve; });
    github.beforeActions = async () => { await actionsGate; return undefined; };
    await cache.refresh();
    let serviceRelease!: () => void;
    serviceGate = new Promise<void>(resolve => { serviceRelease = resolve; });
    const newer = cache.refresh("service");
    try {
      actionsRelease();
      await vi.waitFor(() => expect(cache.snapshot().rows.find(row => row.repoId === repoId)?.checks).toBe("SUCCESS"));
    } finally { serviceRelease(); await newer; }
    expect(cache.snapshot().rows.find(row => row.repoId === repoId)?.checks).toBe("SUCCESS");
  });

  it("discards late check marks after a repository changes sign-in", async () => {
    const repoId = "example/sign-in";
    const { deps, pr } = await integration("0.11.4", undefined, [repoId]);
    const oldToken = github.token;
    let token = oldToken;
    deps.withToken = (repo, operation) => operation(repo === repoId ? token : oldToken);
    github.rollupDeniedTokens.add(oldToken);
    github.register(repoId, [{ ...pr, requestedReviewers: [], action: "success" }]);
    let entered!: () => void;
    let release!: () => void;
    const enteredGate = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    github.beforeActions = async repo => {
      if (repo === repoId) { entered(); await gate; }
      return undefined;
    };
    const cache = createInboxCache(deps);
    await cache.refresh();
    await enteredGate;
    let published!: () => void;
    const publication = new Promise<void>(resolve => { published = resolve; });
    try {
      token = "fixture-new-token";
      github.requireToken(repoId, token);
      await cache.refresh("force");
      expect(cache.snapshot().rows.find(row => row.repoId === repoId)?.checks).toBeNull();
      await vi.waitFor(() => expect(cache.snapshot().rows[0]?.pr.owner?.name).toBe("Mira Quill"));
      deps.changed = () => published();
    } finally { release(); }
    await publication;
    expect(cache.snapshot().rows.find(row => row.repoId === repoId)?.checks).toBeNull();
  });

  it("uses only the latest Actions run for each workflow and event", async () => {
    const { pr, repositories } = await integration();
    const repoId = repositories[0]!.repoId;
    github.rollupDeniedTokens.add(github.token);
    const run = { workflow_id: 7, event: "pull_request", run_number: 2, run_attempt: 1, status: "completed", conclusion: "success" };
    const older = { ...run, run_number: 1, conclusion: "cancelled" };
    const cancelledAttempt = { ...run, run_attempt: 1, conclusion: "cancelled" };
    const retry = { ...run, run_attempt: 2 };
    github.register(repoId, [{ ...pr, actionRuns: [older, cancelledAttempt, retry] }]);
    async function checks() {
      const listing = await listInboxPrs([repoId], github.token);
      const source = listing.repositories[repoId];
      if (!source || "error" in source) throw new Error("Missing listing");
      return (await enrichInboxChecks(repoId, source.prs, github.token))[0]?.checks;
    }
    expect(await checks()).toBe("SUCCESS");
    github.register(repoId, [{ ...pr, headSha: "c".repeat(40), actionRuns: [retry, { ...run, event: "push", conclusion: "failure" }] }]);
    expect(await checks()).toBe("FAILURE");
  });

  it("uses the signed-in viewer for each credential when verifying requests", async () => {
    const repoIds = ["cedar/first", "birch/second", "maple/third"];
    const { deps, pr } = await integration("0.11.3", undefined, repoIds);
    for (const [index, repoId] of repoIds.entries()) {
      github.requireToken(repoId, `fixture-token-${index}`, `viewer-${index}`);
      github.register(repoId, [{ ...pr, requestedReviewers: [index === 1 ? "viewer-0" : `viewer-${index}`] }]);
    }
    deps.withToken = (repoId, operation) => operation(`fixture-token-${repoIds.indexOf(repoId)}`);
    const cache = createInboxCache(deps);
    const snapshot = await cache.refresh();
    expect(snapshot.rows.map(row => [row.repoId, row.viewer, row.label])).toEqual(expect.arrayContaining(repoIds.map((repoId, index) => [repoId, `viewer-${index}`, null])));
    expect((await cache.verify({ repoId: repoIds[1]!, prNumber: 1 }))?.viewer).toBe("viewer-1");
  });

  it("keeps the last row and its age when one assigned service fails", async () => {
    const { cache, services } = await integration();
    const first = await cache.refresh();
    await services[0]!.server.close();
    const next = await cache.refresh("service");
    expect(next.rows.map(row => row.state)).toEqual(["OPEN", "OPEN"]);
    expect(next.rows[0]?.service.observedAt).toBe(first.rows[0]?.service.observedAt);
    expect(next.rows[0]?.service.error).toBeTruthy();
    expect(next.rows[1]?.service.error).toBeNull();
  });

  it("publishes the available server before a slow server answers", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { cache, deps, repositories } = await integration("0.11.3", () => gate);
    let completed = false;
    const firstRow = new Promise<void>(resolve => {
      deps.changed = snapshot => {
        if (snapshot.rows.some(row => row.repoId === repositories[1]!.repoId && row.state === "OPEN")) resolve();
      };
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
    expect(retained?.state).toBe("OPEN");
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
      expect(current.rows.find(row => row.repoId === repositories[0]!.repoId)?.label).toBe("Draft");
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
    expect((await restarted.hydrate()).liveRepositories).toEqual({});
    const result = await restarted.refresh();
    expect(result.liveRepositories[repoId]).toBe(result.repositories[repoId]?.observedAt);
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
    expect(closed.rows.find(row => row.repoId === repoId)?.state).toBe("MERGED");
    expect(github.inboxCandidateRequests).toBe(1);
    const previousReads = services[0]!.reads.length;
    advancePoll();
    expect((await cache.refresh()).rows.find(row => row.repoId === repoId)?.state).toBe("MERGED");
    expect(github.inboxCandidateRequests).toBe(1);
    expect(services[0]!.reads).toHaveLength(previousReads);
    const saved = JSON.parse(readFileSync(deps.cachePath, "utf8")) as { github: Array<[string, unknown]> };
    expect(saved.github.some(([key]) => key === repoId + "#1")).toBe(false);
  });

  it("opens the exact named review even when it becomes a draft during verification", async () => {
    const { deps, pr, repositories } = await integration("0.11.3");
    const first = repositories[0]!;
    const inbox = inboxWithRealReviewers(deps);
    await inbox.refresh();
    github.beforeDetails = repoId => {
      if (repoId === first.repoId) github.updatePullRequest(first.repoId, { ...pr, draft: true });
    };
    const result = await inbox.openPr({ repoId: first.repoId, prNumber: 1 });
    expect(result.pr.draft).toBe(true);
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

  it("paginates repositories and latest opinionated reviews, retaining independent successful repository results", async () => {
    const { pr } = await integration();
    github.register("example/many", Array.from({ length: 101 }, (_, i) => ({
      ...pr, number: i + 1, opinionatedReviews: i === 100 ? [...Array.from({ length: 20 }, () => "APPROVED"), "CHANGES_REQUESTED"] : [],
    })));
    github.unavailableRepositories.add("example/first");
    const listing = await listInboxPrs(["example/first", "example/many"], github.token);
    expect(listing.repositories["example/first"]).toHaveProperty("error");
    const many = listing.repositories["example/many"];
    expect(many && "prs" in many && many.prs.length).toBe(101);
    if (many && "prs" in many) expect(many.prs.at(-1)?.latestOpinionatedReviews?.nodes.at(-1)?.state).toBe("CHANGES_REQUESTED");
    const targeted = await getInboxPr("example/many", 101, github.token);
    expect(targeted.pr.latestOpinionatedReviews?.nodes).toHaveLength(21);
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
  github.updatePullRequest(repo.repoId, { ...pr, stack: after });
  const view = await inbox.openPr({ repoId: repo.repoId, prNumber: 1 });
  expect(view.pr.stack).toEqual(after ?? null);
  expect(services[0]!.storage.getPrContext(repo.repoId, 1)).toMatchObject({ stackId: after?.id ?? null, stackSize: after?.size ?? null, stackPosition: after?.position ?? null });
});
