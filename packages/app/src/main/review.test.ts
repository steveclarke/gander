import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { SERVICE_VERSION, type PrSummary } from "@gander/shared";
import { buildServer } from "../../../service/src/server.js";
import { openStorage, type Storage } from "../../../service/src/storage.js";
import { makeFixtureRepo, type FixtureRepo } from "./fixtures.js";
import { createGitEngine, type GitEngine } from "./git.js";
import { createServiceClient, ServiceConnectionError } from "./service-client.js";
import { OUTDATED_TERMINAL_DIFF, STALE_SERVICE_DATA_WRITE_ERROR } from "../service-errors.js";
import { createReviewer as createRealReviewer, type Reviewer, type ReviewerDeps } from "./review.js";

let fixture: FixtureRepo; let clonesRoot: string; let dbDir: string;
let storage: Storage; let server: FastifyInstance; let reviewer: Reviewer; let port: number;

async function currentPr(fx: FixtureRepo): Promise<PrSummary> {
  const headSha = await fx.git(["rev-parse", "refs/pull/1/head"]);
  const baseSha = await fx.git(["rev-parse", "main"]);
  return { githubId: "PR_test_1", number: 1, title: "Feature", body: "", draft: false, baseRef: "main", baseSha, headRef: "feature", owner: null, stack: null, headSha };
}

function createReviewer(deps: Omit<ReviewerDeps, "getPr">): Reviewer {
  return createRealReviewer({
    ...deps,
    async getPr(repoId, prNumber) {
      const pr = (await deps.listPrs(repoId)).find((item) => item.number === prNumber);
      if (!pr) throw new Error(`Missing fixture PR #${prNumber}`);
      return { pr };
    },
  });
}

beforeEach(async () => {
  fixture = await makeFixtureRepo();
  clonesRoot = mkdtempSync(join(tmpdir(), "gander-clones-"));
  dbDir = mkdtempSync(join(tmpdir(), "gander-db-"));
  storage = openStorage(join(dbDir, "t.db"));
  server = buildServer({ storage, token: "t", version: SERVICE_VERSION });
  await server.listen({ port: 0, host: "127.0.0.1" });
  port = (server.addresses()[0] as { port: number }).port;

  reviewer = createReviewer({
    git: createGitEngine(clonesRoot),
    service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
    listPrs: async () => [await currentPr(fixture)],
    enqueueFilesViewed: () => {},
    repoUrl: () => fixture.dir,
    machine: "test-machine",
  });
});
afterEach(async () => {
  await server.close(); storage.close();
  for (const d of [fixture.dir, clonesRoot, dbDir]) rmSync(d, { recursive: true, force: true });
});

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

async function advanceReviewedFile(): Promise<void> {
  await fixture.git(["checkout", "feature"]);
  writeFileSync(join(fixture.dir, "a.rb"), "class A\n  def go; puts :new_head; end\nend\n");
  await fixture.git(["commit", "-am", "advance the PR"]);
  await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
  await fixture.git(["checkout", "main"]);
}

describe("review pipeline", () => {
  it("records stack siblings from a fresh GitHub list even after a different client advanced the sibling", async () => {
    const repo = "acme/atlas";
    const pr = { ...await currentPr(fixture), stack: { id: 9, size: 2, position: 1 } };
    const sibling = {
      ...pr, number: 2, headRef: "second", stack: { ...pr.stack, position: 2 },
    };
    let listedSibling = sibling;
    const service = createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" }));
    const stacked = createRealReviewer({
      git: createGitEngine(clonesRoot), service,
      listPrs: async () => [pr, listedSibling],
      getPr: async () => ({ pr }),
      enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "first-machine",
    });
    await stacked.listPrsWithProgress(repo);
    await advanceReviewedFile();
    listedSibling = { ...sibling, headSha: (await currentPr(fixture)).headSha };
    await service.setPrContext(repo, sibling.number, {
      headRef: sibling.headRef, title: sibling.title, headSha: listedSibling.headSha,
      stackId: sibling.stack.id, stackSize: sibling.stack.size, stackPosition: sibling.stack.position,
    });

    await stacked.openPr(repo, pr.number);
    expect(storage.getPrContext(repo, sibling.number)?.headSha).toBe(listedSibling.headSha);
    expect(storage.getPrContext(repo, pr.number)?.headRef).toBe(pr.headRef);
  });

  it.each(["merged", "closed"] as const)("keeps the latest snapshot when an older review is %s", async (closedAs) => {
    const repo = "acme/atlas";
    let terminal: typeof closedAs | undefined;
    const firstMachine = createRealReviewer({
      git: createGitEngine(clonesRoot),
      service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
      listPrs: async () => [],
      getPr: async () => ({ pr: await currentPr(fixture), ...(terminal ? { closedAs: terminal } : {}) }),
      enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "first-machine",
    });
    const original = await firstMachine.openPr(repo, 1);
    const draft = { ...firstMachine.captureNote(repo, 1, { path: "a.rb", line: 1 }), text: "A note from the earlier revision" };
    const noted = await firstMachine.addNote(repo, 1, draft);
    const noteId = noted.notes[0]!.id;

    await advanceReviewedFile();
    await reviewer.openPr(repo, 1);
    await reviewer.setChecked(repo, 1, "a.rb", true);
    const newer = storage.getSnapshot(repo, 1, "a.rb");
    expect(newer?.headContent).toContain("new_head");
    terminal = closedAs;
    const displayed = await firstMachine.refreshPr(repo, 1);
    expect(displayed.closedAs).toBe(closedAs);
    expect(displayed.files[0]?.headContent).toBe(original.files[0]?.headContent);
    expect(displayed.serviceStateFresh).not.toBe(false);

    const reason = /final head or base branch differs from the displayed diff/i;
    await expect(firstMachine.setChecked(repo, 1, "a.rb", true)).rejects.toThrow(reason);
    await expect(firstMachine.setChecked(repo, 1, "a.rb", false)).rejects.toThrow(reason);
    await expect(firstMachine.setCheckedMany(repo, 1, ["a.rb", "b.rb"], true)).rejects.toThrow(reason);
    await expect(firstMachine.addNote(repo, 1, draft)).rejects.toThrow(reason);
    expect(storage.getSnapshot(repo, 1, "a.rb")).toEqual(newer);
    expect(storage.getReview(repo, 1).files[0]?.checked).toBe(true);
    expect(storage.listNotes(repo, 1)).toHaveLength(1);
    await firstMachine.updateNote(repo, 1, noteId, { text: "Edited without using the diff" });
    expect(storage.listNotes(repo, 1)[0]?.text).toBe("Edited without using the diff");
  });

  it("blocks checkoffs and new notes when a pull request closes after retargeting at the same head", async () => {
    const repo = "acme/atlas";
    const original = await currentPr(fixture);
    let details: { pr: PrSummary; closedAs?: "closed" } = { pr: original };
    const firstMachine = createRealReviewer({
      git: createGitEngine(clonesRoot),
      service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
      listPrs: async () => [],
      getPr: async () => details,
      enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "first-machine",
    });
    const displayed = await firstMachine.openPr(repo, 1);
    await fixture.git(["branch", "integration", "main"]);
    details = { pr: { ...original, baseRef: "integration" }, closedAs: "closed" };

    const closed = await firstMachine.refreshPr(repo, 1);
    expect(closed.closedAs).toBe("closed");
    expect(closed.pr.headSha).toBe(details.pr.headSha);
    expect(closed.pr.baseRef).toBe("main");
    expect(closed.files).toEqual(displayed.files);
    await expect(firstMachine.setChecked(repo, 1, "a.rb", true)).rejects.toThrow(/base branch differs/i);
    await expect(firstMachine.addNote(repo, 1, { path: "a.rb", line: 1, text: "Uses the old base", headSha: null, sourceContext: null }))
      .rejects.toThrow(/base branch differs/i);
    expect(storage.getSnapshot(repo, 1, "a.rb")).toBeNull();
    expect(storage.listNotes(repo, 1)).toEqual([]);
  });

  it("opens the review and lists progress when remote ref verification fails", async () => {
    const repo = "acme/atlas";
    await reviewer.openPr(repo, 1);
    await reviewer.setChecked(repo, 1, "a.rb", true);
    const old = storage.getReview(repo, 1).files[0]!;
    await advanceReviewedFile();
    const pr = await currentPr(fixture);
    await fixture.git(["update-ref", "refs/pull/2/head", pr.headSha]);
    storage.putFileState(repo, 2, {
      path: old.path, checked: true, baseHash: old.baseHash, headHash: old.headHash,
      ...storage.getSnapshot(repo, 1, old.path)!, machine: "test-machine",
    });

    const git = createGitEngine(clonesRoot);
    const checks: Array<readonly string[]> = [];
    const failing = createReviewer({
      git: {
        ...git,
        remoteRefs(clone, refs) {
          checks.push(refs);
          return git.remoteRefs(join(clone, "missing"), refs);
        },
      },
      service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
      listPrs: async () => [pr, { ...pr, number: 2 }],
      enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "test-machine",
    });

    expect((await failing.openPr(repo, 1)).files[0]).toMatchObject({ checked: false, changedSince: true });
    expect(checks).toHaveLength(1);
    const progress = await failing.listPrsWithProgress(repo);
    expect(progress.map((item) => item.reviewProgress)).toEqual([{ done: 0, total: 2 }, { done: 0, total: 2 }]);
    expect(checks).toEqual([
      ["refs/pull/1/head", "refs/heads/main"],
      ["refs/pull/1/head", "refs/heads/main", "refs/pull/2/head"],
    ]);
    expect(storage.getReview(repo, 1).files[0]).toEqual(old);
    expect(storage.getReview(repo, 2).files[0]?.checked).toBe(true);
  });

  it("keeps the review usable when a cached service version advertises a missing PATCH route", async () => {
    const repo = "acme/atlas";
    await reviewer.openPr(repo, 1);
    await reviewer.setChecked(repo, 1, "a.rb", true);
    const old = storage.getReview(repo, 1).files[0];
    await advanceReviewedFile();

    await server.close();
    server = buildServer({ storage, token: "t", version: "0.11.0" });
    let patchRequests = 0;
    server.addHook("onRequest", async (req, reply) => {
      if (req.method === "PATCH") {
        patchRequests += 1;
        return reply.code(404).send({ error: "route not found" });
      }
    });
    await server.listen({ port, host: "127.0.0.1" });

    const view = await reviewer.openPr(repo, 1);
    expect(view.files[0]).toMatchObject({ checked: false, changedSince: true });
    expect(patchRequests).toBe(1);
    expect(storage.getReview(repo, 1).files[0]).toEqual(old);
    expect((await reviewer.openPr(repo, 1)).files[0]).toMatchObject({ checked: false, changedSince: true });
    expect(patchRequests).toBe(1);
    await reviewer.setChecked(repo, 1, "a.rb", true);
    expect(storage.getReview(repo, 1).files[0]?.headHash).toBe(view.files[0]!.headHash);
  });

  it("preserves a checkoff saved by another client during the PR list fetch", async () => {
    const repo = "acme/atlas";
    await reviewer.openPr(repo, 1);
    await reviewer.setChecked(repo, 1, "a.rb", true);

    await fixture.git(["checkout", "feature"]);
    writeFileSync(join(fixture.dir, "a.rb"), "class A\n  def go; puts 2; end\nend\n");
    await fixture.git(["commit", "-am", "advance the PR"]);
    await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
    await fixture.git(["checkout", "main"]);

    const service = () => createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" }));
    const git = createGitEngine(clonesRoot);
    const other = createReviewer({
      git, service: service(), listPrs: async () => [await currentPr(fixture)],
      enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "other-machine",
    });
    const summaries = createReviewer({
      git: {
        ...git,
        async fetchPrs(clone, prs) {
          await other.openPr(repo, 1);
          await other.setChecked(repo, 1, "a.rb", true);
          await git.fetchPrs(clone, prs);
        },
      },
      service: service(), listPrs: async () => [await currentPr(fixture)],
      enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "test-machine",
    });

    const listed = await summaries.listPrsWithProgress(repo);
    expect(storage.getReview(repo, 1).files[0]).toMatchObject({ checked: true, machine: "other-machine" });
    expect(listed[0]?.reviewProgress).toEqual({ done: 1, total: 2 });
  });

  it.each([SERVICE_VERSION, "0.11.0"])("protects checkoffs with a lagging listing on service %s", async (version) => {
    await server.close();
    const methods: string[] = [];
    server = buildServer({ storage, token: "t", version });
    server.addHook("onRequest", async (req) => { methods.push(req.method); });
    await server.listen({ port, host: "127.0.0.1" });

    const repo = "acme/atlas";
    const stalePr = await currentPr(fixture);
    const lagging = createReviewer({
      git: createGitEngine(join(clonesRoot, "lagging")),
      service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
      listPrs: async () => [stalePr], enqueueFilesViewed: () => {},
      repoUrl: () => fixture.dir, machine: "lagging-machine",
    });
    await lagging.openPr(repo, 1);
    await lagging.setChecked(repo, 1, "a.rb", true);

    await fixture.git(["checkout", "feature"]);
    writeFileSync(join(fixture.dir, "a.rb"), "class A\n  def go; puts 3; end\nend\n");
    await fixture.git(["commit", "-am", "advance the PR"]);
    await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
    await fixture.git(["checkout", "main"]);

    methods.length = 0;
    const current = await reviewer.openPr(repo, 1);
    expect(current.files[0]).toMatchObject({ checked: false, changedSince: true });
    expect(methods.includes("PATCH")).toBe(version === SERVICE_VERSION);
    await reviewer.setChecked(repo, 1, "a.rb", true);
    const newest = storage.getReview(repo, 1).files[0];
    expect(newest).toMatchObject({ checked: true, machine: "test-machine" });

    methods.length = 0;
    expect((await lagging.listPrsWithProgress(repo))[0]?.reviewProgress).toEqual({ done: 0, total: 2 });
    expect(methods).toEqual(["GET", "GET"]);
    expect(storage.getReview(repo, 1).files[0]).toEqual(newest);
  });

  it("derives menu progress from current file content with one batched fetch", async () => {
    const beforeReview = await reviewer.listPrsWithProgress("acme/atlas");
    expect(beforeReview[0]?.reviewProgress).toBeNull();

    await reviewer.openPr("acme/atlas", 1);
    await reviewer.setCheckedMany("acme/atlas", 1, ["a.rb", "b.rb"], true);

    let batchFetches = 0;
    let individualFetches = 0;
    const baseEngine = createGitEngine(clonesRoot);
    const countingEngine: GitEngine = {
      ...baseEngine,
      async fetchPr(clone, prNumber, baseRef) {
        individualFetches += 1;
        return baseEngine.fetchPr(clone, prNumber, baseRef);
      },
      async fetchPrs(clone, prs) {
        batchFetches += 1;
        return baseEngine.fetchPrs(clone, prs);
      },
    };
    const summaryService = createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" }));
    const summaries = createReviewer({
      git: countingEngine,
      service: summaryService,
      listPrs: async () => [await currentPr(fixture)],
      enqueueFilesViewed: () => {},
      repoUrl: () => fixture.dir,
      machine: "test-machine",
    });

    expect((await summaries.listPrsWithProgress("acme/atlas"))[0]?.reviewProgress).toEqual({ done: 2, total: 2 });
    expect(batchFetches).toBe(1);
    expect(individualFetches).toBe(0);

    await server.close();
    await expect(summaries.listPrsWithProgress("acme/atlas")).rejects.toThrow(ServiceConnectionError);

    await fixture.git(["checkout", "feature"]);
    writeFileSync(join(fixture.dir, "a.rb"), "class A\n  def go; puts 1; end\nend\n");
    await fixture.git(["add", "-A"]);
    await fixture.git(["commit", "--amend", "-m", "change reviewed content"]);
    await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
    await fixture.git(["checkout", "main"]);

    server = buildServer({ storage, token: "t", version: SERVICE_VERSION });
    await server.listen({ port, host: "127.0.0.1" });

    expect((await summaries.listPrsWithProgress("acme/atlas"))[0]?.reviewProgress).toEqual({ done: 1, total: 2 });
    expect(storage.getReview("acme/atlas", 1).files.find((file) => file.path === "a.rb")?.checked).toBe(false);
    await expect(summaryService.putFileState("acme/atlas", 1, { path: "b.rb", checked: false }))
      .rejects.toThrow(STALE_SERVICE_DATA_WRITE_ERROR);
  });

  it("openPr returns the PR's files with contents and unchecked state", async () => {
    const view = await reviewer.openPr("acme/atlas", 1);
    expect(view.pr.number).toBe(1);
    expect(view.files.map((f) => [f.path, f.status])).toEqual([["a.rb", "M"], ["b.rb", "A"]]);
    const a = view.files[0]!;
    expect(a.baseContent).toBe("class A\nend\n");
    expect(a.headContent).toBe("class A\n  def go; end\nend\n");
    expect(a.headHash).toBe(sha256(a.headContent!));
    expect(a.checked).toBe(false);
    expect(a.changedSince).toBe(false);
  });

  it("captures source around the selected line when a note is created", async () => {
    await reviewer.openPr("acme/atlas", 1);

    const view = await reviewer.addNote("acme/atlas", 1, { ...reviewer.captureNote("acme/atlas", 1, { path: "a.rb", line: 2 }), text: "Why this method?" });

    expect(view.notes[0]).toMatchObject({
      path: "a.rb",
      line: 2,
      headSha: view.pr.headSha,
      sourceContext: {
        startLine: 1,
        lines: ["class A", "  def go; end", "end", ""],
      },
    });
  });

  it("setChecked persists through the service and survives re-open", async () => {
    await reviewer.openPr("acme/atlas", 1);
    const { view } = await reviewer.setChecked("acme/atlas", 1, "a.rb", true);
    expect(view.files.find((f) => f.path === "a.rb")!.checked).toBe(true);

    const reopened = await reviewer.openPr("acme/atlas", 1);
    expect(reopened.files.find((f) => f.path === "a.rb")!.checked).toBe(true);
  });

  it("setCheckedMany checks a batch from the cached view and persists it", async () => {
    await reviewer.openPr("acme/atlas", 1);
    const { view } = await reviewer.setCheckedMany("acme/atlas", 1, ["a.rb", "b.rb"], true);
    expect(view.files.every((f) => f.checked)).toBe(true);
    const reopened = await reviewer.openPr("acme/atlas", 1);
    expect(reopened.files.every((f) => f.checked)).toBe(true);
  });

  it("queues each saved checkoff for the GitHub pull request", async () => {
    const calls: Array<[string, string[], boolean, string]> = [];
    const mirrored = createReviewer({
      git: createGitEngine(clonesRoot),
      service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
      listPrs: async () => [await currentPr(fixture)],
      enqueueFilesViewed: (...args) => { calls.push(args); },
      repoUrl: () => fixture.dir,
      machine: "test-machine",
    });
    await mirrored.openPr("acme/atlas", 1);

    const checked = await mirrored.setCheckedMany("acme/atlas", 1, ["a.rb", "b.rb"], true);
    const unchecked = await mirrored.setChecked("acme/atlas", 1, "a.rb", false);

    expect(checked.githubError).toBeNull();
    expect(unchecked.githubError).toBeNull();
    expect(calls).toEqual([
      ["PR_test_1", ["a.rb", "b.rb"], true, "acme/atlas"],
      ["PR_test_1", ["a.rb"], false, "acme/atlas"],
    ]);
  });

  it("keeps the Gander checkoff and reports when the GitHub update cannot be queued", async () => {
    const mirrored = createReviewer({
      git: createGitEngine(clonesRoot),
      service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
      listPrs: async () => [await currentPr(fixture)],
      enqueueFilesViewed: () => { throw new Error("queue is not writable"); },
      repoUrl: () => fixture.dir,
      machine: "test-machine",
    });
    await mirrored.openPr("acme/atlas", 1);

    const result = await mirrored.setChecked("acme/atlas", 1, "a.rb", true);

    expect(result.view.files.find((file) => file.path === "a.rb")?.checked).toBe(true);
    expect(result.githubError).toMatch(/saved as reviewed in Gander.*GitHub.*could not be queued.*queue is not writable/s);
    expect(storage.getReview("acme/atlas", 1).files.find((file) => file.path === "a.rb")?.checked).toBe(true);
  });

  it("setChecked throws if the PR was never opened", async () => {
    await expect(reviewer.setChecked("acme/atlas", 1, "a.rb", true)).rejects.toThrow(/must be opened/i);
  });

  it("diffs a renamed file against its merge-base path instead of reading it as wholly added", async () => {
    // A rename with a content change is the case where the base side exists only under
    // the old path. Reading the new path at the merge base returns "absent", which
    // showFile reports as null content, and the reviewer sees every line as newly added.
    // The file is long enough that a one-line edit stays above git's -M similarity
    // threshold, so this is a real R rather than a delete/add pair.
    const original = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n";
    const moved = await makeFixtureRepo({}, { "long.txt": original });
    const movedReviewer = createReviewer({
      git: createGitEngine(clonesRoot),
      service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
      listPrs: async () => [await currentPr(moved)],
      enqueueFilesViewed: () => {},
      repoUrl: () => moved.dir,
      machine: "test-machine",
    });
    try {
      await moved.git(["checkout", "feature"]);
      await moved.git(["mv", "long.txt", "renamed.txt"]);
      writeFileSync(join(moved.dir, "renamed.txt"), original.replace("three\n", "THREE\n"));
      await moved.git(["add", "-A"]);
      await moved.git(["commit", "-m", "rename and edit"]);
      await moved.git(["update-ref", "refs/pull/1/head", await moved.git(["rev-parse", "HEAD"])]);
      await moved.git(["checkout", "main"]);

      const view = await movedReviewer.openPr("acme/moved", 1);
      const renamed = view.files.find((f) => f.path === "renamed.txt");

      expect(renamed?.status).toBe("R");
      expect(renamed?.basePath).toBe("long.txt");
      // The whole point: the base side must carry the pre-rename content, not null.
      expect(renamed?.baseContent).toBe(original);
      expect(renamed?.baseHash).not.toBeNull();
      expect(renamed?.headContent).toBe(original.replace("three\n", "THREE\n"));
    } finally {
      rmSync(moved.dir, { recursive: true, force: true });
    }
  });

  it("content change after checkoff un-checks with changedSince — and identical content survives history rewrites", async () => {
    await reviewer.openPr("acme/atlas", 1);
    await reviewer.setChecked("acme/atlas", 1, "a.rb", true);
    await reviewer.setChecked("acme/atlas", 1, "b.rb", true);

    // Amend the PR: a.rb changes content; b.rb is rewritten into a new commit with identical content.
    await fixture.git(["checkout", "feature"]);
    writeFileSync(join(fixture.dir, "a.rb"), "class A\n  def go; puts 1; end\nend\n");
    await fixture.git(["add", "-A"]);
    await fixture.git(["commit", "--amend", "-m", "rewritten feature"]);
    await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
    await fixture.git(["checkout", "main"]);

    const view = await reviewer.openPr("acme/atlas", 1);
    const a = view.files.find((f) => f.path === "a.rb")!;
    const b = view.files.find((f) => f.path === "b.rb")!;
    expect(a.checked).toBe(false);
    expect(a.changedSince).toBe(true);
    expect(b.checked).toBe(true);        // content identical -> review survives the force-push
    expect(b.changedSince).toBe(false);

    // The un-check was persisted, not just displayed: read storage directly, not
    // just the derived view (which would read false from hash mismatch alone even
    // if the PUT never happened).
    await reviewer.openPr("acme/atlas", 1);
    const stored = storage.getReview("acme/atlas", 1).files.find((f) => f.path === "a.rb")!;
    expect(stored.checked).toBe(false);
  });

  it("changedSince survives a second re-open, after the stored checked flag has already gone false", async () => {
    await reviewer.openPr("acme/atlas", 1);
    await reviewer.setChecked("acme/atlas", 1, "a.rb", true);

    await fixture.git(["checkout", "feature"]);
    writeFileSync(join(fixture.dir, "a.rb"), "class A\n  def go; puts 1; end\nend\n");
    await fixture.git(["add", "-A"]);
    await fixture.git(["commit", "--amend", "-m", "rewritten feature"]);
    await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
    await fixture.git(["checkout", "main"]);

    const first = await reviewer.openPr("acme/atlas", 1);
    expect(first.files.find((f) => f.path === "a.rb")!.changedSince).toBe(true);

    // The stored checked flag is now false, per the persisted-uncheck test above —
    // the flag must still be derived from the hash mismatch, not from `checked`.
    const second = await reviewer.openPr("acme/atlas", 1);
    const a = second.files.find((f) => f.path === "a.rb")!;
    expect(a.checked).toBe(false);
    expect(a.changedSince).toBe(true);
  });

  it("re-checking a changed file clears changedSince and persists the new snapshot", async () => {
    await reviewer.openPr("acme/atlas", 1);
    await reviewer.setChecked("acme/atlas", 1, "a.rb", true);

    await fixture.git(["checkout", "feature"]);
    writeFileSync(join(fixture.dir, "a.rb"), "class A\n  def go; puts 1; end\nend\n");
    await fixture.git(["add", "-A"]);
    await fixture.git(["commit", "--amend", "-m", "rewritten feature"]);
    await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
    await fixture.git(["checkout", "main"]);

    await reviewer.openPr("acme/atlas", 1);
    const { view: reChecked } = await reviewer.setChecked("acme/atlas", 1, "a.rb", true);
    const a = reChecked.files.find((f) => f.path === "a.rb")!;
    expect(a.checked).toBe(true);
    expect(a.changedSince).toBe(false);

    const reopened = await reviewer.openPr("acme/atlas", 1);
    const aReopened = reopened.files.find((f) => f.path === "a.rb")!;
    expect(aReopened.checked).toBe(true);
    expect(aReopened.changedSince).toBe(false);
  });

  it("refreshPr re-reads no blobs when the head is unchanged, and fully recomputes once it moves", async () => {
    let showFileCalls = 0;
    const baseEngine = createGitEngine(clonesRoot);
    const countingEngine: GitEngine = {
      ...baseEngine,
      async showFile(clone, rev, path) {
        showFileCalls += 1;
        return baseEngine.showFile(clone, rev, path);
      },
    };
    const instrumented = createReviewer({
      git: countingEngine,
      service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
      listPrs: async () => [await currentPr(fixture)],
      enqueueFilesViewed: () => {},
      repoUrl: () => fixture.dir,
      machine: "test-machine",
    });

    await instrumented.openPr("acme/atlas", 1);
    const afterOpen = showFileCalls;
    expect(afterOpen).toBeGreaterThan(0);

    // Head hasn't moved: refreshPr must not spawn a single `git show`.
    const unchanged = await instrumented.refreshPr("acme/atlas", 1);
    expect(showFileCalls).toBe(afterOpen);
    expect(unchanged.files.map((f) => f.path)).toEqual(["a.rb", "b.rb"]);

    // Cross-machine sync must still work on the no-blob-read path: a checkoff made
    // "elsewhere" (a direct service call, standing in for another machine) shows up.
    await instrumented.setChecked("acme/atlas", 1, "a.rb", true);
    const afterCheck = await instrumented.refreshPr("acme/atlas", 1);
    expect(showFileCalls).toBe(afterOpen); // still no new blob reads
    expect(afterCheck.files.find((f) => f.path === "a.rb")!.checked).toBe(true);

    // Now genuinely move the PR head — refreshPr must recompute fully.
    await fixture.git(["checkout", "feature"]);
    writeFileSync(join(fixture.dir, "a.rb"), "class A\n  def go; puts 2; end\nend\n");
    await fixture.git(["add", "-A"]);
    await fixture.git(["commit", "-m", "advance the PR"]);
    await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
    await fixture.git(["checkout", "main"]);

    const moved = await instrumented.refreshPr("acme/atlas", 1);
    expect(showFileCalls).toBeGreaterThan(afterOpen);
    expect(moved.files.find((f) => f.path === "a.rb")!.changedSince).toBe(true);
  });

  it("keeps the loaded review readable while offline, fails writes without queuing, and accepts service state on recovery", async () => {
    const loaded = await reviewer.openPr("acme/atlas", 1);
    expect(loaded.files.find((file) => file.path === "a.rb")!.checked).toBe(false);

    await server.close();
    await expect(reviewer.listPrsWithProgress("acme/atlas")).rejects.toThrow(ServiceConnectionError);

    await expect(reviewer.setChecked("acme/atlas", 1, "a.rb", true)).rejects.toThrow(
      /not saved and will not be retried/i,
    );
    expect(loaded.files.find((file) => file.path === "a.rb")!.checked).toBe(false);

    const offline = await reviewer.refreshPr("acme/atlas", 1);
    expect(offline).toEqual({ ...loaded, serviceStateFresh: false });
    expect(offline.files.map((file) => file.path)).toEqual(["a.rb", "b.rb"]);
    await expect(reviewer.addNote("acme/atlas", 1, { path: "a.rb", line: 1, text: "Queued?", headSha: null, sourceContext: null })).rejects.toThrow(
      /not saved and will not be retried/i,
    );
    expect(offline.notes).toEqual([]);

    storage.putFileState("acme/atlas", 1, {
      checked: true,
      path: "a.rb",
      baseHash: loaded.files[0]!.baseHash,
      headHash: loaded.files[0]!.headHash,
      baseContent: loaded.files[0]!.baseContent,
      headContent: loaded.files[0]!.headContent,
      machine: "other-machine",
    });
    server = buildServer({ storage, token: "t", version: SERVICE_VERSION });
    await server.listen({ port, host: "127.0.0.1" });

    await expect(reviewer.setChecked("acme/atlas", 1, "a.rb", false)).rejects.toThrow(
      /refresh it after the service reconnects/i,
    );
    expect(storage.getReview("acme/atlas", 1).files.find((file) => file.path === "a.rb")).toMatchObject({
      checked: true,
      machine: "other-machine",
    });

    const recovered = await reviewer.refreshPr("acme/atlas", 1);
    expect(recovered.files.find((file) => file.path === "a.rb")!.checked).toBe(true);
    expect(storage.getReview("acme/atlas", 1).files.find((file) => file.path === "a.rb")!.machine).toBe("other-machine");
  });

  it("previews a renamed image from its merge-base path on the base side", async () => {
    // An identical rename keeps both hashes real, so neither side short-circuits to
    // "absent" — and showImage raises on a path its revision does not hold, which is what
    // reading the post-rename name at the merge base would do.
    await server.close(); storage.close();
    rmSync(fixture.dir, { recursive: true, force: true });
    const png = readFileSync(join(import.meta.dirname, "../../resources/icon.png"));
    fixture = await makeFixtureRepo({}, { "logo.png": png });
    await fixture.git(["checkout", "feature"]);
    await fixture.git(["mv", "logo.png", "brand.png"]);
    await fixture.git(["commit", "-m", "rename the logo"]);
    await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
    await fixture.git(["checkout", "main"]);

    storage = openStorage(join(dbDir, "renamed-image.db"));
    server = buildServer({ storage, token: "t", version: SERVICE_VERSION });
    await server.listen({ port: 0, host: "127.0.0.1" });
    port = (server.addresses()[0] as { port: number }).port;
    reviewer = createReviewer({
      git: createGitEngine(clonesRoot),
      service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
      listPrs: async () => [await currentPr(fixture)],
      enqueueFilesViewed: () => {},
      repoUrl: () => fixture.dir,
      machine: "test-machine",
    });

    const view = await reviewer.openPr("acme/atlas", 1);
    expect(view.files.find((file) => file.path === "brand.png")).toMatchObject({ status: "R", basePath: "logo.png" });

    const preview = await reviewer.imagePreview("acme/atlas", 1, "brand.png");
    expect(preview.base).toMatchObject({ kind: "image", mediaType: "image/png" });
    expect(preview.head).toMatchObject({ kind: "image", mediaType: "image/png" });
  });

  it("previews modified, added, and deleted images without persisting binary snapshots", async () => {
    await server.close(); storage.close();
    rmSync(fixture.dir, { recursive: true, force: true });
    const basePng = readFileSync(join(import.meta.dirname, "../../resources/icon.png"));
    const headPng = readFileSync(join(import.meta.dirname, "../../resources/icon-dev.png"));
    fixture = await makeFixtureRepo(
      { "modified.png": headPng, "added.png": headPng },
      { "modified.png": basePng, "deleted.png": basePng },
    );
    await fixture.git(["checkout", "feature"]);
    await fixture.git(["rm", "deleted.png"]);
    await fixture.git(["commit", "--amend", "--no-edit"]);
    await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
    await fixture.git(["checkout", "main"]);

    storage = openStorage(join(dbDir, "images.db"));
    server = buildServer({ storage, token: "t", version: SERVICE_VERSION });
    await server.listen({ port: 0, host: "127.0.0.1" });
    port = (server.addresses()[0] as { port: number }).port;
    reviewer = createReviewer({
      git: createGitEngine(clonesRoot),
      service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
      listPrs: async () => [await currentPr(fixture)],
      enqueueFilesViewed: () => {},
      repoUrl: () => fixture.dir,
      machine: "test-machine",
    });

    const view = await reviewer.openPr("acme/atlas", 1);
    expect(view.files.find((file) => file.path === "modified.png")).toMatchObject({
      status: "M", baseContent: null, headContent: null,
    });
    await expect(reviewer.imagePreview("acme/atlas", 1, "modified.png")).resolves.toMatchObject({
      base: { kind: "image", mediaType: "image/png" },
      head: { kind: "image", mediaType: "image/png" },
    });
    await expect(reviewer.imagePreview("acme/atlas", 1, "added.png")).resolves.toMatchObject({
      base: { kind: "absent" }, head: { kind: "image" },
    });
    await expect(reviewer.imagePreview("acme/atlas", 1, "deleted.png")).resolves.toMatchObject({
      base: { kind: "image" }, head: { kind: "absent" },
    });

    await reviewer.setChecked("acme/atlas", 1, "modified.png", true);
    expect(storage.getSnapshot("acme/atlas", 1, "modified.png")).toMatchObject({
      baseContent: null, headContent: null,
    });
  });
});


it("keeps newer state when a stale displayed diff is checked in another client", async () => {
  const repo = "acme/atlas";
  const oldView = await reviewer.openPr(repo, 1);
  await advanceReviewedFile();
  const latestView = await reviewer.refreshPr(repo, 1);
  await reviewer.setChecked(repo, 1, "a.rb", true, latestView.files);
  const current = storage.getReview(repo, 1).files[0]!;
  const snapshot = storage.getSnapshot(repo, 1, "a.rb");

  const result = await reviewer.setCheckedMany(repo, 1, ["b.rb", "a.rb"], true, oldView.files);
  expect(result.checkoffError).toContain("changed elsewhere");
  expect(result.view.files.find(file => file.path === "a.rb")?.checked).toBe(true);
  expect(result.view.files.find(file => file.path === "b.rb")?.checked).toBe(false);
  expect(storage.getReview(repo, 1).files).toEqual([current]);
  expect(storage.getSnapshot(repo, 1, "a.rb")).toEqual(snapshot);
});

it("refuses a retained closed diff after the base moves without changing the PR head", async () => {
  const repo = "acme/atlas";
  await advanceReviewedFile();
  let closed = false;
  const old = createRealReviewer({
    git: createGitEngine(clonesRoot),
    service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
    listPrs: async () => [],
    getPr: async () => ({ pr: await currentPr(fixture), ...(closed ? { closedAs: "closed" as const } : {}) }),
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "old-machine",
  });
  const original = await old.openPr(repo, 1);
  await fixture.git(["merge", "--ff-only", "feature~1"]);
  const latest = await reviewer.openPr(repo, 1);
  expect(latest.pr.headSha).toBe(original.pr.headSha);
  expect(latest.files.find(file => file.path === "a.rb")?.baseHash).not.toBe(original.files.find(file => file.path === "a.rb")?.baseHash);
  await reviewer.setChecked(repo, 1, "a.rb", true);
  const current = storage.getReview(repo, 1).files;
  closed = true;
  await old.refreshPr(repo, 1);
  await expect(old.setChecked(repo, 1, "a.rb", true)).rejects.toThrow(/displayed diff/);
  expect(storage.getReview(repo, 1).files).toEqual(current);
});

it("refuses a second tick on an obsolete diff after a conflict until the diff reloads", async () => {
  const repo = "acme/atlas";
  let listed = await currentPr(fixture);
  const old = createReviewer({
    git: createGitEngine(join(clonesRoot, "old")),
    service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
    listPrs: async () => [listed],
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "old-machine",
  });
  await old.openPr(repo, 1);
  await advanceReviewedFile();
  await reviewer.openPr(repo, 1);
  await reviewer.setChecked(repo, 1, "a.rb", true);
  const current = storage.getReview(repo, 1).files;
  const first = await old.setChecked(repo, 1, "a.rb", true);
  expect(first.checkoffError).toContain("changed elsewhere");
  await expect(old.setChecked(repo, 1, "a.rb", true)).rejects.toThrow(/refresh|reload/i);
  expect(storage.getReview(repo, 1).files).toEqual(current);
  // A refresh that still sees a lagging GitHub listing must not make the old
  // diff writable either.
  await old.refreshPr(repo, 1);
  await expect(old.setChecked(repo, 1, "a.rb", true)).rejects.toThrow(/reload/i);
  expect(storage.getReview(repo, 1).files).toEqual(current);
  listed = await currentPr(fixture);
  await old.refreshPr(repo, 1);
  await old.setChecked(repo, 1, "a.rb", false);
  expect((await old.setChecked(repo, 1, "a.rb", true)).view.files.find(file => file.path === "a.rb")?.checked).toBe(true);
  expect((await old.setChecked(repo, 1, "b.rb", true)).view.files.find(file => file.path === "b.rb")?.checked).toBe(true);
});

async function advanceUnrelatedBase(): Promise<void> {
  await fixture.git(["checkout", "main"]);
  writeFileSync(join(fixture.dir, "unchanged.txt"), "another PR changed this file\n");
  await fixture.git(["commit", "-am", "unrelated base change"]);
}

it("keeps a closed review writable when the base tip moved but the merge base did not", async () => {
  const repo = "acme/atlas";
  let closed = false;
  const old = createRealReviewer({
    git: createGitEngine(clonesRoot),
    service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
    listPrs: async () => [],
    getPr: async () => ({ pr: await currentPr(fixture), ...(closed ? { closedAs: "merged" as const } : {}) }),
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "old-machine",
  });
  const original = await old.openPr(repo, 1);
  const before = await fixture.git(["merge-base", "main", "feature"]);
  await advanceUnrelatedBase();
  expect((await currentPr(fixture)).baseSha).not.toBe(original.pr.baseSha);
  expect(await fixture.git(["merge-base", "main", "feature"])).toBe(before);
  closed = true;
  const retained = await old.refreshPr(repo, 1);
  expect(retained.diffOutdated).toBe(false);
  const { view } = await old.setChecked(repo, 1, "a.rb", true);
  expect(view.files.find(file => file.path === "a.rb")?.checked).toBe(true);
});

it.each([
  { state: "same merge base", outdated: false },
  { state: "changed merge base", outdated: true },
  { state: "unreadable merge base", outdated: true },
])("uses the same terminal diff warning on refresh and selection for $state", async ({ state, outdated }) => {
  const repo = "acme/atlas";
  let live = await currentPr(fixture);
  let closed = false;
  const client = createRealReviewer({
    git: createGitEngine(clonesRoot),
    service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
    listPrs: async () => [live],
    getPr: async () => ({ pr: live, ...(closed ? { closedAs: "merged" as const } : {}) }),
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "test-machine",
  });
  const original = await client.openPr(repo, 1);
  if (state === "changed merge base") await fixture.git(["merge", "--ff-only", "feature"]);
  else await advanceUnrelatedBase();
  live = await currentPr(fixture);
  if (state === "unreadable merge base") live = { ...live, baseSha: "0".repeat(40) };
  expect(live.baseSha).not.toBe(original.pr.baseSha);
  closed = true;
  const refreshed = await client.refreshPr(repo, 1);
  const selected = await client.retainedTerminalPr(repo, live, "merged");
  expect([refreshed.diffOutdated, selected.diffOutdated]).toEqual([outdated, outdated]);
  expect(selected.files.map(file => file.headHash)).toEqual(original.files.map(file => file.headHash));
  expect(selected.serviceStateFresh).toBe(false);
});

it("rechecks a changed file in one click after an unrelated base tip advance", async () => {
  const repo = "acme/atlas";
  await reviewer.openPr(repo, 1);
  await reviewer.setChecked(repo, 1, "a.rb", true);
  await advanceReviewedFile();
  const displayed = await reviewer.refreshPr(repo, 1);
  const file = displayed.files.find(file => file.path === "a.rb")!;
  expect(file.changedSince).toBe(true);
  await advanceUnrelatedBase();
  const { view } = await reviewer.setChecked(repo, 1, "a.rb", true, displayed.files);
  expect(view.files.find(file => file.path === "a.rb")?.checked).toBe(true);
  expect(storage.getReview(repo, 1).files[0]).toMatchObject({ checked: true, baseHash: file.baseHash, headHash: file.headHash });
});


it("keeps the closed diff readable and blocks ticks when the recorded base cannot be fetched", async () => {
  const repo = "acme/atlas";
  let closed = false;
  const old = createRealReviewer({
    git: createGitEngine(join(clonesRoot, "old")),
    service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
    listPrs: async () => [],
    getPr: async () => {
      const pr = await currentPr(fixture);
      return closed ? { pr: { ...pr, baseSha: "0".repeat(40) }, closedAs: "closed" as const } : { pr };
    },
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "old-machine",
  });
  await advanceReviewedFile();
  await old.openPr(repo, 1);
  // Advance the base into the feature ancestry without changing the head.
  await fixture.git(["merge", "--ff-only", "feature~1"]);
  await reviewer.openPr(repo, 1);
  await reviewer.setChecked(repo, 1, "a.rb", true);
  const current = storage.getReview(repo, 1).files[0];
  closed = true;
  const retained = await old.refreshPr(repo, 1);
  expect(retained.diffOutdated).toBe(true);
  expect(retained.files.find(file => file.path === "a.rb")?.checkoffStale).toBe(true);
  await expect(old.setChecked(repo, 1, "a.rb", true)).rejects.toThrow(OUTDATED_TERMINAL_DIFF);
  expect(storage.getReview(repo, 1).files[0]).toEqual(current);
  await expect(old.setChecked(repo, 1, "b.rb", true)).rejects.toThrow(OUTDATED_TERMINAL_DIFF);
});

it("guards a mismatched newer snapshot when a lagging listing cannot be verified", async () => {
  const repo = "acme/atlas";
  const listed = await currentPr(fixture);
  const git = createGitEngine(join(clonesRoot, "old"));
  const old = createReviewer({
    git: { ...git, remoteRefs: (clone, refs) => git.remoteRefs(join(clone, "missing"), refs) },
    service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
    listPrs: async () => [listed],
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "old-machine",
  });
  await old.openPr(repo, 1);
  await advanceReviewedFile();
  await reviewer.openPr(repo, 1);
  await reviewer.setChecked(repo, 1, "a.rb", true);
  const current = storage.getReview(repo, 1).files[0];
  const retained = await old.refreshPr(repo, 1);
  expect(retained.files.find(file => file.path === "a.rb")?.changedSince).toBe(true);
  await expect(old.setChecked(repo, 1, "a.rb", true)).rejects.toThrow(/could not verify git refs/i);
  expect(storage.getReview(repo, 1).files[0]).toEqual(current);
  expect((await old.setChecked(repo, 1, "b.rb", true)).view.files.find(file => file.path === "b.rb")?.checked).toBe(true);
});

it("rechecks a previously verified changed diff when Git refs become unavailable", async () => {
  const repo = "acme/atlas";
  let remoteAvailable = true;
  const git = createGitEngine(clonesRoot);
  const client = createReviewer({
    git: { ...git, remoteRefs: (clone, refs) => git.remoteRefs(remoteAvailable ? clone : join(clone, "missing"), refs) },
    service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
    listPrs: async () => [await currentPr(fixture)],
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "verified-machine",
  });
  await client.openPr(repo, 1);
  await client.setChecked(repo, 1, "a.rb", true);
  await advanceReviewedFile();
  const displayed = await client.refreshPr(repo, 1);
  expect(displayed.files.find(file => file.path === "a.rb")?.changedSince).toBe(true);
  expect(storage.getReview(repo, 1).files[0]?.checked).toBe(false);
  remoteAvailable = false;
  expect((await client.setChecked(repo, 1, "a.rb", true, displayed.files)).view.files.find(file => file.path === "a.rb")?.checked).toBe(true);
});

it("opens the exact verified base even when the fetched base ref has advanced", async () => {
  const repo = "example/atlas";
  const pr = await currentPr(fixture);
  await fixture.git(["merge", "--ff-only", "feature"]);
  const exact = createRealReviewer({
    git: createGitEngine(clonesRoot),
    service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
    listPrs: async () => [pr], getPr: async () => ({ pr }),
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "test-machine",
  });
  const view = await exact.openVerifiedPr(repo, 1, { headSha: pr.headSha, baseSha: pr.baseSha });
  expect(view.reviewHeadSha).toBe(pr.headSha);
  expect(view.files.map(file => file.path)).toEqual(["a.rb", "b.rb"]);
});

it("re-verifies an exact open after waiting for an earlier load", async () => {
  const repo = "acme/atlas";
  const verified = await currentPr(fixture);
  let hold = false;
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const client = createRealReviewer({
    git: createGitEngine(clonesRoot),
    service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
    listPrs: async () => [await currentPr(fixture)],
    getPr: async () => {
      const pr = await currentPr(fixture);
      if (hold) { hold = false; entered(); await held; }
      return { pr };
    },
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "test-machine",
  });
  await client.openPr(repo, 1);
  hold = true;
  const earlier = client.refreshPr(repo, 1);
  await waiting;
  const opening = client.openVerifiedPr(repo, 1, verified, undefined, verified);
  const settled = Promise.allSettled([earlier, opening]);
  try {
    await advanceReviewedFile();
    release();
    const [, result] = await settled;
    expect(result).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("changed during verification") }) });
  } finally { release(); await settled; }
});

it("re-verifies an exact open when an intervening write requires a retry", async () => {
  const repo = "acme/atlas";
  const verified = await currentPr(fixture);
  const service = createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" }));
  let hold = false;
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const client = createRealReviewer({
    git: createGitEngine(clonesRoot),
    service: { ...service, getReview: async (...args) => {
      const state = await service.getReview(...args);
      if (hold) { hold = false; entered(); await held; }
      return state;
    } },
    listPrs: async () => [await currentPr(fixture)], getPr: async () => ({ pr: await currentPr(fixture) }),
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "test-machine",
  });
  await client.openPr(repo, 1);
  hold = true;
  const opening = client.openVerifiedPr(repo, 1, verified, undefined, verified);
  const settled = Promise.allSettled([opening]);
  await waiting;
  try {
    await client.setChecked(repo, 1, "a.rb", true);
    await advanceReviewedFile();
    release();
    const [result] = await settled;
    expect(result).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("changed during verification") }) });
  } finally { release(); await settled; }
});

it("rejects a reviewed snapshot or image read that no longer matches the displayed file hashes", async () => {
  const repo = "acme/atlas";
  const first = await reviewer.openPr(repo, 1);
  const saved = first.files.find(file => file.path === "a.rb")!;
  const checked = (await reviewer.setChecked(repo, 1, saved.path, true)).view.files.find(file => file.path === saved.path)!.checkoff!;
  expect(await reviewer.reviewedSnapshot(repo, 1, saved.path, checked)).toBe(saved.headContent);
  await advanceReviewedFile();
  const second = await reviewer.refreshPr(repo, 1);
  const live = second.files.find(file => file.path === saved.path)!;
  const rechecked = (await reviewer.setChecked(repo, 1, live.path, true)).view.files.find(file => file.path === live.path)!.checkoff!;
  await expect(reviewer.reviewedSnapshot(repo, 1, saved.path, checked)).rejects.toThrow("does not match the displayed review");
  expect(await reviewer.reviewedSnapshot(repo, 1, live.path, rechecked)).toBe(live.headContent);
  await expect(reviewer.imagePreview(repo, 1, saved.path, { baseHash: saved.baseHash, headHash: saved.headHash })).rejects.toThrow("changed since the displayed review");
});

it("a late open refresh cannot replace an explicitly selected terminal view", async () => {
  const repo = "acme/atlas";
  let live = await currentPr(fixture);
  let closed = false;
  let gate: Promise<void> | null = null;
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const client = createRealReviewer({
    git: createGitEngine(clonesRoot),
    service: createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" })),
    listPrs: async () => [live],
    getPr: async () => {
      const details = { pr: live, ...(closed ? { closedAs: "merged" as const } : {}) };
      if (gate) { const pending = gate; gate = null; entered(); await pending; }
      return details;
    },
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "test-machine",
  });
  const original = await client.openPr(repo, 1);
  gate = held;
  const refreshing = client.refreshPr(repo, 1);
  await waiting;
  try {
    await advanceReviewedFile();
    live = { ...await currentPr(fixture), title: "Live merged title" };
    closed = true;
    const retained = await client.retainedTerminalPr(repo, live, "merged");
    expect(retained).toMatchObject({ closedAs: "merged", diffOutdated: true, serviceStateFresh: false });
    release();
    const after = await refreshing;
    expect(after).toMatchObject({ closedAs: "merged", diffOutdated: true, serviceStateFresh: false });
    expect(after.pr.title).toBe(live.title);
    expect(after.files).toEqual(original.files);
  } finally { release(); await refreshing.catch(() => {}); }
});

it.each([
  { encoding: "Latin-1", bytes: Buffer.from("city,café\n", "latin1"), expected: "city,caf�\n" },
  { encoding: "binary", bytes: Buffer.from([0x00, 0x01, 0xfe]), expected: null },
])("returns the saved $encoding snapshot when its raw Git hash differs from decoded text", async ({ bytes, expected }) => {
  const repo = "acme/atlas";
  const path = "data.csv";
  await fixture.git(["checkout", "feature"]);
  writeFileSync(join(fixture.dir, path), bytes);
  await fixture.git(["add", path]);
  await fixture.git(["commit", "-m", "Add the reviewed data file"]);
  await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
  await fixture.git(["checkout", "main"]);
  const first = await reviewer.openPr(repo, 1);
  const file = first.files.find(candidate => candidate.path === path)!;
  expect(file.headContent).toBe(expected);
  expect(file.headHash).not.toBeNull();
  await reviewer.setChecked(repo, 1, path, true);
  await fixture.git(["checkout", "feature"]);
  writeFileSync(join(fixture.dir, path), "city,updated\n");
  await fixture.git(["commit", "-am", "Change the reviewed data"]);
  await fixture.git(["update-ref", "refs/pull/1/head", await fixture.git(["rev-parse", "HEAD"])]);
  await fixture.git(["checkout", "main"]);
  const live = (await reviewer.refreshPr(repo, 1)).files.find(candidate => candidate.path === path)!;
  expect(live.changedSince).toBe(true);
  expect(live.checkoff?.headHash).toBe(file.headHash);
  await expect(reviewer.reviewedSnapshot(repo, 1, path, live.checkoff!)).resolves.toBe(expected);
});

it("rejects a snapshot when another reviewer replaces its checkoff during the content read", async () => {
  const repo = "acme/atlas";
  const service = createServiceClient(() => ({ url: `http://127.0.0.1:${port}`, token: "t" }));
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const client = createReviewer({
    git: createGitEngine(clonesRoot),
    service: { ...service, async getSnapshot(repoId, number, path) {
      const snapshot = await service.getSnapshot(repoId, number, path);
      enter();
      await held;
      return snapshot;
    } },
    listPrs: async () => [await currentPr(fixture)],
    enqueueFilesViewed: () => {}, repoUrl: () => fixture.dir, machine: "first-machine",
  });
  await client.openPr(repo, 1);
  const checked = (await client.setChecked(repo, 1, "a.rb", true)).view.files.find(file => file.path === "a.rb")!.checkoff!;
  const pending = client.reviewedSnapshot(repo, 1, "a.rb", checked);
  await entered;
  try {
    await advanceReviewedFile();
    await reviewer.openPr(repo, 1);
    await reviewer.setChecked(repo, 1, "a.rb", true);
    release();
    await expect(pending).rejects.toThrow("does not match the displayed review");
  } finally { release(); await pending.catch(() => {}); }
});
