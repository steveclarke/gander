import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../../../service/src/server.js";
import { openStorage } from "../../../service/src/storage.js";
import { GithubServer, type PullRequestFixture } from "../../e2e/fixtures/github-server.js";
import { makeFixtureRepo } from "./fixtures.js";
import { createGitEngine } from "./git.js";
import { createInboxCache } from "./inbox-cache.js";
import { getInboxPr, listInboxPrs } from "./github.js";
import type { RepoEntry } from "@gander/shared";

let github: GithubServer;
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

async function integration(version = "0.11.2") {
  const root = mkdtempSync(join(tmpdir(), "gander-inbox-"));
  const fixture = await makeFixtureRepo();
  const baseSha = await fixture.git(["rev-parse", "main"]);
  const headSha = await fixture.git(["rev-parse", "refs/pull/1/head"]);
  const pr: PullRequestFixture = { number: 1, title: "First", baseSha, headSha, requestedReviewers: ["e2e-reviewer"] };
  const repositories: RepoEntry[] = ["example/first", "example/second"].map((repoId, index) => ({
    repoId, serverId: String(index), url: fixture.dir, localPath: fixture.dir,
  }));
  const services = await Promise.all(repositories.map(async repo => {
    const storage = openStorage(join(root, repo.serverId + ".db"));
    const server = buildServer({ storage, token: "t", version });
    const reads: Array<{ method: string; url: string; body: unknown }> = [];
    server.addHook("preHandler", async request => { reads.push({ method: request.method, url: request.url, body: request.body }); });
    const url = await server.listen({ host: "127.0.0.1", port: 0 });
    close.push(async () => { await server.close(); storage.close(); });
    github.register(repo.repoId, [pr]);
    return { storage, server, reads, url };
  }));
  const cache = createInboxCache({
    repos: () => repositories,
    connection: repoId => ({ url: services[repositories.findIndex(repo => repo.repoId === repoId)]!.url, token: "t" }),
    token: async () => github.token, git: createGitEngine(join(root, "clones")),
    cachePath: join(root, "candidates.json"), changed: () => {},
  });
  return { cache, repositories, services, pr, fixture };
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
        expect(paths).toEqual([`/api/reviews/${repo.repoId}`, `/api/reviews/${repo.repoId}/1/notes`]);
      }
      expect(await cache.verify({ repoId: repo.repoId, prNumber: 1 }, true)).not.toBeNull();
      expect(service.storage.getPrContext(repo.repoId, 1)).toBeNull();
      expect(service.storage.listReviews(repo.repoId)).toEqual([]);
      expect(service.reads.filter(request => request.method !== "GET" && request.url !== "/api/inbox")).toEqual([]);
    }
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
