import { describe, expect, it } from "vitest";
import { unreachableReason } from "@gander/shared";
import type { LocalFileEntry, LocalView, PrListItem, PrView } from "@gander/shared";
import type { GanderApi } from "./api.js";
import { createStore, readable } from "./store.js";
import { DEFAULT_APP_SETTINGS } from "../../settings.js";
import { STALE_SERVICE_DATA_WRITE_ERROR } from "../../service-errors.js";

const prView = (checkedPaths: string[] = []): PrView => ({
  pr: { githubId: "PR_test_1", number: 1, title: "T", body: "", draft: false, baseRef: "main", baseSha: "a", headRef: "feature", owner: null, stack: null, headSha: "b" },
  files: [
    { path: "a.rb", status: "M", baseContent: "o", headContent: "n", baseHash: "b1", headHash: "h1", checked: checkedPaths.includes("a.rb"), changedSince: false },
    { path: "b.rb", status: "A", baseContent: null, headContent: "x", baseHash: null, headHash: "h2", checked: checkedPaths.includes("b.rb"), changedSince: false },
  ],
  notes: [],
});

const localView = (files: LocalView["files"] = [{
  path: "working.ts", status: "M", baseContent: "old\n", headContent: "new\n", baseHash: "base", headHash: "head",
}]): LocalView => ({
  worktree: { path: "/tmp/local-worktree", branch: "feature", headSha: "abc123", locked: false },
  defaultBranch: "main",
  mergeBaseSha: "base-sha",
  files,
});

function fakeApi(overrides: Partial<GanderApi> = {}): GanderApi {
  return {
    initialWindowState: {
      windowStyle: "native-titlebar",
      colorTheme: "Catppuccin Mocha",
      isDevelopment: false,
      worktreeLabel: null,
    },
    listRepos: async () => [{ repoId: "acme/atlas", url: "u", localPath: "/tmp/atlas" }],
    chooseLocalRepo: async () => null,
    removeRepo: async () => {},
    listWorktrees: async () => [],
    listPrs: async () => [{ githubId: "PR_test_1", number: 1, title: "T", body: "", draft: false, baseRef: "main", baseSha: "a", headRef: "feature", owner: null, stack: null, headSha: "b", reviewProgress: null }],
    inboxSnapshot: async () => ({ sequence: 0, viewer: null, repositories: {}, rows: [] }),
    refreshInbox: async () => ({ sequence: 0, viewer: null, repositories: {}, rows: [] }),
    openInboxCandidate: async () => null,
    finishInbox: async () => ({ finished: null, next: null }),
    reopenInbox: async () => {},
    openInboxPr: async () => prView(),
    onInboxPreview: () => () => {},
    onInboxChanged: () => () => {},
    cachedPr: async () => null,
    openPr: async () => prView(),
    setChecked: async (_r, _n, path, checked) => ({ view: prView(checked ? [path] : []), githubError: null }),
    setCheckedMany: async (_r, _n, paths) => ({ view: prView(paths), githubError: null }),
    refreshPr: async () => prView(),
    lastReview: async () => null,
    initialTarget: async () => null,
    onServersChanged: () => () => {},
    getServers: async () => ({ servers: [{ id: "one", name: "One", url: "http://service", token: "t" }], repos: [], githubToken: "", fromEnvironment: false }),
    removeServer: async () => {}, setRepoServer: async () => {}, changeRepoServer: async () => false,
    onChooseServer: () => () => {}, answerServerChoice: async () => {},
    setGithubToken: async () => ({ ok: true as const, login: "octocat" }),
    githubViewedSyncStatus: async () => ({ pending: 0, failed: 0, message: null }),
    onGithubViewedSyncStatus: () => () => {},
    retryGithubViewedSync: async () => {},
    dismissGithubViewedSync: async () => {},
    testConnection: async () => ({ ok: true, version: "0.1.0", compatibility: "compatible" }),
    saveServer: async () => ({ ok: true, version: "0.1.0", compatibility: "compatible" }),
    onOpenTarget: () => () => {},
    serviceStatus: async () => ({ state: "connected", serviceVersion: "0.1.0", supportedVersion: "0.1.0" }),
    reviewedSnapshot: async () => null,
    imagePreview: async () => ({ base: { kind: "absent" }, head: { kind: "absent" } }),
    openLocal: async () => { throw new Error("no local fixture"); },
    listLocalFiles: async () => [{ path: "working.ts", kind: "file" }],
    localFile: async (_path, filePath) => ({ path: filePath, content: "new\n", hash: "hash", binary: false }),
    refreshLocal: async () => { throw new Error("no local fixture"); },
    localImagePreview: async () => ({ base: { kind: "absent" }, head: { kind: "absent" } }),
    closeLocal: async () => {},
    onLocalViewChanged: () => () => {},
    captureNoteDraft: async () => "draft",
    saveNoteDraft: async () => prView(),
    discardNoteDraft: async () => {},
    updateNote: async () => prView(),
    deleteNote: async () => prView(),
    getSettings: async () => ({
      editor: { fontFamily: "monospace", fontSize: 16 },
      window: DEFAULT_APP_SETTINGS.window,
      workbench: DEFAULT_APP_SETTINGS.workbench,
    }),
    updateSettings: async (settings) => settings,
    onOpenSettings: () => () => {},
    onCommand: () => () => {},
    getZoomLevel: async () => 0,
    setZoomLevel: async (level) => level,
    onZoomChanged: () => () => {},
    ...overrides,
  };
}

describe("store", () => {
  it("tracks background GitHub Viewed work and surfaces permanent failures", async () => {
    const listeners: Array<(status: { pending: number; failed: number; message: string | null }) => void> = [];
    const store = createStore(fakeApi({
      githubViewedSyncStatus: async () => ({ pending: 2, failed: 0, message: null }),
      onGithubViewedSyncStatus: (next) => { listeners.push(next); return () => {}; },
    }));

    await store.loadGithubViewedSync();
    expect(store.githubViewedSync).toEqual({ pending: 2, failed: 0, message: null });

    const message = "GitHub Viewed sync failed for a.rb: Bad credentials. The Gander review is saved.";
    listeners[0]!({ pending: 0, failed: 1, message });
    expect(store.githubViewedSync.failed).toBe(1);
    expect(store.error).toBe(message);

    listeners[0]!({ pending: 0, failed: 0, message: null });
    expect(store.error).toBeNull();
  });

  it("shows a GitHub sync failure in the banner once, not on every status update", () => {
    const listeners: Array<(status: { pending: number; failed: number; message: string | null }) => void> = [];
    const store = createStore(fakeApi({
      onGithubViewedSyncStatus: (next) => { listeners.push(next); return () => {}; },
    }));
    const failure = { pending: 0, failed: 2, message: "GitHub Viewed sync failed for a.rb: Something went wrong. The Gander review is saved." };

    listeners[0]!(failure);
    expect(store.error).toBe(failure.message);
    store.dismissError();
    listeners[0]!(failure);
    expect(store.error).toBeNull();
    expect(store.githubViewedSync.failed).toBe(2);

    listeners[0]!({ pending: 0, failed: 0, message: null });
    listeners[0]!(failure);
    expect(store.error).toBe(failure.message);
  });

  it("retries and dismisses failed GitHub sync through the main process", async () => {
    const calls: string[] = [];
    const store = createStore(fakeApi({
      retryGithubViewedSync: async () => { calls.push("retry"); },
      dismissGithubViewedSync: async () => { calls.push("dismiss"); },
    }));
    await store.retryGithubViewedSync();
    await store.dismissGithubViewedSync();
    expect(calls).toEqual(["retry", "dismiss"]);
  });

  it("opens a target naming a repository and pull request", async () => {
    const store = createStore(fakeApi());
    await store.loadRepos();
    await store.openTarget({ repoId: "acme/atlas", prNumber: 1 });
    expect(store.currentRepoId).toBe("acme/atlas");
    expect(store.view?.files).toHaveLength(2);
    expect(store.selectedPath).toBe("a.rb");
  });

  // Switching repositories clears the loaded view, which bumps the generation counter.
  // A generation read before that ran looked superseded by this call's own work, so the
  // repository opened and the pull request silently did not.
  it("opens the pull request even when another repository was already loaded", async () => {
    const store = createStore(fakeApi({
      listRepos: async () => [
        { repoId: "acme/atlas", url: "u", localPath: "/tmp/atlas" },
        { repoId: "acme/beacon", url: "u2", localPath: "/tmp/beacon" },
      ],
    }));
    await store.loadRepos();
    await store.openTarget({ repoId: "acme/beacon", prNumber: 1 });
    expect(store.currentRepoId).toBe("acme/beacon");

    await store.openTarget({ repoId: "acme/atlas", prNumber: 1 });

    expect(store.currentRepoId).toBe("acme/atlas");
    expect(store.view).not.toBeNull();
  });

  // The 30-second poll can be mid-flight when the reviewer opens a pull request, which
  // closes the worktree in the main process. Its refusal reached the reviewer as an error
  // naming a worktree they had already left.
  it("discards a local refresh the reviewer has already moved on from", async () => {
    let release: () => void = () => {};
    const worktree = { path: "/tmp/beacon", headSha: "b", branch: "main", locked: false };
    const localView: LocalView = { worktree, defaultBranch: "main", mergeBaseSha: "a", files: [] };
    const store = createStore(fakeApi({
      listRepos: async () => [
        { repoId: "acme/atlas", url: "u", localPath: "/tmp/atlas" },
        { repoId: "acme/beacon", url: "u2", localPath: "/tmp/beacon" },
      ],
      listWorktrees: async () => [worktree],
      openLocal: async () => localView,
      refreshLocal: async () => new Promise<LocalView>((_resolve, reject) => {
        release = () => reject(new Error("/tmp/beacon is not the open local worktree"));
      }),
    }));
    await store.loadRepos();
    await store.selectRepo("acme/beacon");
    await store.openLocal("/tmp/beacon");

    const refreshing = store.refresh();
    await store.openTarget({ repoId: "acme/atlas", prNumber: 1 });
    release();
    await refreshing;

    expect(store.error).toBeNull();
    expect(store.currentRepoId).toBe("acme/atlas");
  });

  it("opens a target naming only a repository", async () => {
    const store = createStore(fakeApi());
    await store.loadRepos();
    await store.openTarget({ repoId: "acme/atlas", prNumber: null });
    expect(store.targetRepoId).toBe("acme/atlas");
    expect(store.currentRepoId).toBeNull();
    expect(store.prs).toHaveLength(1);
    expect(store.view).toBeNull();
  });

  it("refuses a command-line target that has not been opened from disk", async () => {
    const store = createStore(fakeApi({ listRepos: async () => [] }));
    await store.loadRepos();
    await store.openTarget({ repoId: "acme/new", prNumber: null });
    expect(store.targetRepoId).toBeNull();
    expect(store.error).toBe("acme/new is not registered. Open one of its checkout folders first.");
  });

  // bin/gander registers a repository in the main process as it opens one, which happens
  // after the renderer last read the list. Without the re-read, the first open of a
  // checkout the app has not seen always failed.
  it("re-reads the repository list before refusing a target", async () => {
    let registered = false;
    const store = createStore(fakeApi({
      listRepos: async () => (registered ? [{ repoId: "acme/atlas", url: "u", localPath: "/p" }] : []),
    }));
    await store.loadRepos();
    registered = true;

    await store.openTarget({ repoId: "acme/atlas", prNumber: null });

    expect(store.error).toBeNull();
    expect(store.targetRepoId).toBe("acme/atlas");
  });

  it("loads repos, selects one, opens a PR, tracks progress", async () => {
    const store = createStore(fakeApi());
    await store.loadRepos();
    await store.selectRepo("acme/atlas");
    expect(store.prs).toHaveLength(1);
    await store.openPr(1);
    expect(store.view?.files).toHaveLength(2);
    expect(store.progress()).toEqual({ done: 0, total: 2 });
    await store.setChecked("a.rb", true);
    expect(store.progress()).toEqual({ done: 1, total: 2 });
    expect(store.prs[0]?.reviewProgress).toEqual({ done: 1, total: 2 });
    await store.setChecked("a.rb", false);
    expect(store.prs[0]?.reviewProgress).toEqual({ done: 0, total: 2 });
  });

  it("shows a GitHub mirror failure without losing the saved Gander checkoff", async () => {
    const store = createStore(fakeApi({
      setChecked: async (_repoId, _prNumber, path) => ({
        view: prView([path]),
        githubError: `${path} saved as reviewed in Gander, but GitHub did not mirror 1 file`,
      }),
    }));
    await store.loadRepos();
    await store.selectRepo("acme/atlas");
    await store.openPr(1);

    await store.setChecked("a.rb", true);

    expect(store.view?.files.find((file) => file.path === "a.rb")?.checked).toBe(true);
    expect(store.error).toMatch(/saved as reviewed in Gander/);
  });

  it("registers and selects a repository from a chosen checkout", async () => {
    const store = createStore(fakeApi({
      chooseLocalRepo: async () => ({ repoId: "acme/new", url: "https://github.com/acme/new", localPath: "/tmp/new" }),
      listRepos: async () => [{ repoId: "acme/new", url: "https://github.com/acme/new", localPath: "/tmp/new" }],
    }));
    await store.chooseLocalRepo();
    expect(store.targetRepoId).toBe("acme/new");
    expect(store.currentRepoId).toBeNull();
    expect(store.prs).toHaveLength(1);
  });

  it("removes a repository without leaving its local view active", async () => {
    const opened = localView();
    let removed: string | null = null;
    const store = createStore(fakeApi({
      listWorktrees: async () => [opened.worktree],
      openLocal: async () => opened,
      removeRepo: async (repoId) => { removed = repoId; },
      listRepos: async () => removed === null
        ? [{ repoId: "acme/atlas", url: "u", localPath: "/tmp/atlas" }]
        : [],
    }));
    await store.loadRepos();
    await store.selectRepo("acme/atlas");
    await store.openLocal(opened.worktree.path);

    await store.removeRepo("acme/atlas");

    expect(removed).toBe("acme/atlas");
    expect(store.repos).toEqual([]);
    expect(store.targetRepoId).toBeNull();
    expect(store.localView).toBeNull();
  });

  it("opens a stateless local worktree without creating pull request review state", async () => {
    const opened = localView();
    const store = createStore(fakeApi({
      listWorktrees: async () => [opened.worktree],
      openLocal: async () => opened,
    }));
    await store.selectRepo("acme/atlas");
    await store.openLocal(opened.worktree.path);

    expect(store.view).toBeNull();
    expect(store.localView).toEqual(opened);
    expect(store.files()).toEqual(opened.files);
    expect(store.selectedPath).toBe("working.ts");
    expect(store.progress()).toEqual({ done: 0, total: 0 });
    expect(store.targetWorktreePath).toBe(opened.worktree.path);
    expect(store.localFile?.content).toBe("new\n");
  });

  it("loads Explorer directories only when the reviewer expands them", async () => {
    const opened = localView();
    const requested: string[] = [];
    const store = createStore(fakeApi({
      listWorktrees: async () => [opened.worktree],
      openLocal: async () => opened,
      listLocalFiles: async (_path, directory = "") => {
        requested.push(directory);
        return directory === ""
          ? [{ path: "src", kind: "directory" }, { path: "README.md", kind: "file" }]
          : [{ path: "src/main.ts", kind: "file" }];
      },
    }));

    await store.selectRepo("acme/atlas");
    await store.openLocal(opened.worktree.path);

    expect(requested).toEqual([""]);
    expect(store.localFiles).toEqual([
      { path: "src", kind: "directory" },
      { path: "README.md", kind: "file" },
    ]);
    expect(store.selectedPath).toBe("README.md");

    await store.loadLocalDirectory("src");
    expect(requested).toEqual(["", "src"]);
    expect(store.localFiles).toContainEqual({ path: "src/main.ts", kind: "file" });
    expect(store.loadedLocalDirectories).toEqual(["src"]);
  });

  it("keeps the worktree and pull request targets while moving between their views", async () => {
    const opened = localView();
    const store = createStore(fakeApi({
      listWorktrees: async () => [opened.worktree],
      openLocal: async () => opened,
    }));
    await store.loadRepos();
    await store.selectRepo("acme/atlas");
    await store.openLocal(opened.worktree.path);
    store.showLocalSurface("changes");
    await store.openPr(1);

    expect(store.targetRepoId).toBe("acme/atlas");
    expect(store.targetWorktreePath).toBe(opened.worktree.path);
    expect(store.selectedPrNumber).toBe(1);
    expect(store.view?.pr.number).toBe(1);

    await store.openLocal(opened.worktree.path);
    expect(store.localView?.worktree.path).toBe(opened.worktree.path);
    expect(store.selectedPrNumber).toBe(1);
  });

  it("retains the chosen worktree when the current repository is targeted again", async () => {
    const main = localView().worktree;
    const feature = { ...main, path: "/tmp/feature-worktree", branch: "feature/filters" };
    const store = createStore(fakeApi({
      listWorktrees: async () => [main, feature],
      openLocal: async (_repoId, path) => localView().worktree.path === path
        ? localView()
        : { ...localView(), worktree: feature },
    }));

    await store.selectRepo("acme/atlas");
    await store.openLocal(feature.path);
    await store.selectRepo("acme/atlas");

    expect(store.targetWorktreePath).toBe(feature.path);
  });

  it("changes the global target and closes the previous repository view", async () => {
    const opened = localView();
    let closeCalls = 0;
    const store = createStore(fakeApi({
      listWorktrees: async () => [opened.worktree],
      openLocal: async () => opened,
      closeLocal: async () => { closeCalls++; },
    }));
    await store.selectRepo("acme/atlas");
    await store.openLocal(opened.worktree.path);

    await store.selectRepo("acme/other");

    expect(store.targetRepoId).toBe("acme/other");
    expect(store.currentRepoId).toBeNull();
    expect(store.localView).toBeNull();
    expect(store.selectedPrNumber).toBeNull();
    expect(closeCalls).toBe(1);
  });

  it("does not let a slow repository load replace the newer target", async () => {
    let resolveFirst!: (prs: PrListItem[]) => void;
    const first = new Promise<PrListItem[]>((resolve) => { resolveFirst = resolve; });
    const store = createStore(fakeApi({
      listPrs: async (repoId) => repoId === "acme/first" ? first : [{ ...prView().pr, number: 2, title: "Second", reviewProgress: null }],
    }));

    const slow = store.selectRepo("acme/first");
    await store.selectRepo("acme/second");
    resolveFirst([{ ...prView().pr, title: "First", reviewProgress: null }]);
    await slow;

    expect(store.targetRepoId).toBe("acme/second");
    expect(store.prs.map((pr) => pr.title)).toEqual(["Second"]);
  });

  it("applies watched local changes and surfaces watcher failures", async () => {
    let notify: Parameters<GanderApi["onLocalViewChanged"]>[0] | undefined;
    const initial = localView();
    const store = createStore(fakeApi({
      openLocal: async () => initial,
      onLocalViewChanged: (listener) => { notify = listener; return () => {}; },
    }));
    await store.selectRepo("acme/atlas");
    await store.openLocal(initial.worktree.path);
    store.showLocalSurface("changes");

    const next = localView([{ path: "new-file.ts", status: "A", baseContent: null, headContent: "new\n", baseHash: null, headHash: "next" }]);
    notify?.({ path: initial.worktree.path, view: next, error: null });
    expect(store.localView).toEqual(next);
    expect(store.selectedPath).toBe("new-file.ts");

    notify?.({ path: initial.worktree.path, view: null, error: "git diff failed: permission denied" });
    expect(store.error).toContain("permission denied");
  });

  it("discards an Explorer refresh that finishes after switching worktrees", async () => {
    const first = localView();
    const second = { ...localView(), worktree: { ...localView().worktree, path: "/tmp/second", branch: "second" } };
    let notify: Parameters<GanderApi["onLocalViewChanged"]>[0] | undefined;
    let deferFirst = false;
    let resolveOld!: (files: LocalFileEntry[]) => void;
    const store = createStore(fakeApi({
      openLocal: async (_repo, path) => path === first.worktree.path ? first : second,
      listLocalFiles: async (path) => {
        if (path === first.worktree.path && deferFirst) return new Promise((resolve) => { resolveOld = resolve; });
        return [{ path: path === first.worktree.path ? "first.ts" : "second.ts", kind: "file" }];
      },
      localFile: async (_path, filePath) => ({ path: filePath, content: filePath, hash: filePath, binary: false }),
      onLocalViewChanged: (listener) => { notify = listener; return () => {}; },
    }));
    await store.selectRepo("acme/atlas");
    await store.openLocal(first.worktree.path);
    deferFirst = true;
    notify?.({ path: first.worktree.path, view: first, error: null });
    await Promise.resolve();
    await store.openLocal(second.worktree.path);
    resolveOld([{ path: "stale.ts", kind: "file" }]);
    await Promise.resolve();
    await Promise.resolve();

    expect(store.localView?.worktree.path).toBe(second.worktree.path);
    expect(store.localFiles).toEqual([{ path: "second.ts", kind: "file" }]);
    expect(store.localFile?.path).toBe("second.ts");
  });

  it("captures errors into store.error instead of throwing", async () => {
    const store = createStore(fakeApi({ listPrs: async () => { throw new Error("GitHub API 403: rate limited"); } }));
    await store.loadRepos();
    await store.selectRepo("acme/atlas");
    expect(store.error).toMatch(/403/);
  });

  it("clears error on the next successful action", async () => {
    let fail = true;
    const store = createStore(fakeApi({ listPrs: async () => { if (fail) throw new Error("boom"); return []; } }));
    await store.selectRepo("acme/atlas");
    expect(store.error).toMatch(/boom/);
    fail = false;
    await store.selectRepo("acme/atlas");
    expect(store.error).toBeNull();
  });

  it("refresh replaces the view but keeps the selected path", async () => {
    const store = createStore(fakeApi());
    await store.loadRepos();
    await store.selectRepo("acme/atlas");
    await store.openPr(1);
    store.select("b.rb");
    await store.refresh();
    expect(store.selectedPath).toBe("b.rb");
    expect(store.view).not.toBeNull();
  });

  it("refreshPrs picks up a pull request opened after the repository was targeted", async () => {
    // The list arrives once, when the repository becomes the target. Without a way to ask
    // again, a pull request opened in a browser or by an agent never reaches the reviewer.
    let open = [{ ...prView().pr, number: 1, title: "First", reviewProgress: null }];
    const store = createStore(fakeApi({ listPrs: async () => open }));
    await store.loadRepos();
    await store.selectRepo("acme/atlas");
    expect(store.prs.map((pr) => pr.number)).toEqual([1]);

    open = [...open, { ...prView().pr, number: 2, title: "Second", reviewProgress: null }];
    await store.refreshPrs();

    expect(store.prs.map((pr) => pr.number)).toEqual([1, 2]);
  });

  it("refreshPrs leaves an error on screen and never flags the workbench busy", async () => {
    // It also runs on window focus, where clearing the reviewer's error or flashing a
    // spinner would be an interruption they did not ask for.
    let fail = true;
    const store = createStore(fakeApi({
      listPrs: async () => { if (fail) throw new Error("GitHub API 403: rate limited"); return []; },
    }));
    await store.loadRepos();
    await store.selectRepo("acme/atlas");
    expect(store.error).toMatch(/403/);

    fail = false;
    const pending = store.refreshPrs();
    expect(store.busy).toBe(false);
    await pending;

    expect(store.error).toMatch(/403/);
    expect(store.busy).toBe(false);
  });

  it("says why the pull request list is empty when GitHub could not be asked", async () => {
    // An empty list reads as "this repository has nothing open". When the fetch failed it
    // is a lie, and the reviewer goes looking at the repository instead of their token.
    let fail = true;
    const store = createStore(fakeApi({
      listPrs: async () => { if (fail) throw new Error("No GitHub token. Add one in Settings"); return []; },
    }));
    await store.loadRepos();
    await store.selectRepo("acme/atlas");

    expect(store.prs).toEqual([]);
    expect(store.prsError).toMatch(/No GitHub token/);

    fail = false;
    await store.refreshPrs();

    expect(store.prsError).toBeNull();
  });

  it("marks a first or switched list as loading until its answer arrives", async () => {
    let resolve!: (prs: PrListItem[]) => void;
    let answer = new Promise<PrListItem[]>((done) => { resolve = done; });
    const store = createStore(fakeApi({ listPrs: async () => answer }));
    const first = store.selectRepo("acme/first");
    await Promise.resolve();
    expect(store.prsLoading).toBe(true);
    resolve([]);
    await first;
    expect(store.prsLoading).toBe(false);

    answer = new Promise((done) => { resolve = done; });
    const second = store.selectRepo("acme/second");
    await Promise.resolve();
    expect(store.prsLoading).toBe(true);
    expect(store.prs).toEqual([]);
    resolve([]);
    await second;
    expect(store.prsLoading).toBe(false);
  });

  it("keeps the target's last list on failure and ignores a late refresh after switching", async () => {
    const first = { ...prView().pr, title: "First", reviewProgress: null };
    let failure = false;
    let late: Promise<PrListItem[]> | null = null;
    const store = createStore(fakeApi({
      listPrs: async (repoId) => {
        if (repoId === "acme/first" && late) return late;
        if (failure) throw new Error("Offline");
        return [first];
      },
    }));
    await store.selectRepo("acme/first");
    failure = true;
    await store.refreshPrs();
    expect(store.prs).toEqual([first]);
    expect(store.prsError).toBe("Offline");

    let resolve!: (prs: PrListItem[]) => void;
    late = new Promise((done) => { resolve = done; });
    const pending = store.refreshPrs();
    await store.selectRepo("acme/second");
    expect(store.prs).toEqual([]);
    expect(store.prsError).toBe("Offline");
    resolve([first]);
    await pending;
    expect(store.prs).toEqual([]);
    expect(store.prsError).toBe("Offline");

    failure = false;
    await store.refreshPrs();
    expect(store.prsError).toBeNull();
  });

  it("refreshPrs does nothing when no repository is targeted", async () => {
    let calls = 0;
    const store = createStore(fakeApi({ listPrs: async () => { calls += 1; return []; } }));
    await store.refreshPrs();
    expect(calls).toBe(0);
  });

  it("busy is true only while a long-running action is in flight, and clears even on failure", async () => {
    let resolveOpen!: () => void;
    const store = createStore(fakeApi({
      openPr: () => new Promise((resolve) => { resolveOpen = () => resolve(prView()); }),
    }));
    await store.loadRepos();
    await store.selectRepo("acme/atlas");
    expect(store.busy).toBe(false);

    const opening = store.openPr(1);
    expect(store.busy).toBe(true);
    resolveOpen();
    await opening;
    expect(store.busy).toBe(false);

    const failing = createStore(fakeApi({ listPrs: async () => { throw new Error("boom"); } }));
    await failing.selectRepo("acme/atlas");
    expect(failing.busy).toBe(false); // guard() swallows the error, withBusy's finally still clears it
  });

  describe("restoreLastReview", () => {
    it("reopens the last reviewed pull request", async () => {
      const store = createStore(fakeApi({ lastReview: async () => ({ repoId: "acme/atlas", prNumber: 1 }) }));
      await store.loadRepos();
      await store.restoreLastReview();
      expect(store.currentRepoId).toBe("acme/atlas");
      expect(store.view?.pr.number).toBe(1);
    });

    it("does nothing when there is no last review", async () => {
      const store = createStore(fakeApi());
      await store.loadRepos();
      await store.restoreLastReview();
      expect(store.currentRepoId).toBeNull();
      expect(store.view).toBeNull();
    });

    it("skips a repository that is no longer registered", async () => {
      const store = createStore(fakeApi({ lastReview: async () => ({ repoId: "acme/removed", prNumber: 1 }) }));
      await store.loadRepos();
      await store.restoreLastReview();
      expect(store.currentRepoId).toBeNull();
      expect(store.error).toBeNull();
    });

    it("opens on the empty state, not an error banner, when the pull request is gone", async () => {
      // A merged pull request's refs disappear between launches. That is ordinary, and
      // greeting the reader with a red banner about it would be noise.
      const store = createStore(fakeApi({
        lastReview: async () => ({ repoId: "acme/atlas", prNumber: 1 }),
        openPr: async () => { throw new Error("git rev-parse refs/gander/pr/1 failed"); },
      }));
      await store.loadRepos();
      await store.restoreLastReview();
      expect(store.view).toBeNull();
      expect(store.error).toBeNull();
    });
  });

  describe("errors", () => {
    it("keeps an error on screen until the reviewer acts, not until the next poll", async () => {
      let fail = true;
      const store = createStore(fakeApi({
        refreshPr: async () => { if (fail) throw new Error("Gander service unreachable"); return prView(); },
      }));
      await store.loadRepos();
      await store.selectRepo("acme/atlas");
      await store.openPr(1);

      await store.refresh();
      expect(store.error).toContain("unreachable");

      // The background poll succeeding must not wipe a failure the reviewer has not seen.
      fail = false;
      await store.refresh();
      expect(store.error).toContain("unreachable");

      store.dismissError();
      expect(store.error).toBeNull();
    });

    it("clears a stale error when the reviewer presses Fetch origin", async () => {
      let fail = true;
      const store = createStore(fakeApi({
        refreshPr: async () => { if (fail) throw new Error("Gander service unreachable"); return prView(); },
      }));
      await store.loadRepos();
      await store.selectRepo("acme/atlas");
      await store.openPr(1);
      await store.refresh();
      expect(store.error).toContain("unreachable");

      // Pressing the button is the reviewer saying "try again" — the poll is not.
      fail = false;
      await store.fetchNow();
      expect(store.error).toBeNull();
    });

    it("clears the error when the reviewer starts something new", async () => {
      let fail = true;
      const store = createStore(fakeApi({
        listPrs: async () => { if (fail) throw new Error("GitHub API 403"); return []; },
      }));
      await store.loadRepos();
      await store.selectRepo("acme/atlas");
      expect(store.error).toContain("403");

      fail = false;
      await store.selectRepo("acme/atlas");
      expect(store.error).toBeNull();
    });

    it("records when the pull request was last fetched", async () => {
      const store = createStore(fakeApi());
      await store.loadRepos();
      await store.selectRepo("acme/atlas");
      expect(store.lastFetchAt).toBeNull();
      await store.openPr(1);
      expect(store.lastFetchAt).not.toBeNull();
    });

    it("records the service handshake state", async () => {
      const store = createStore(fakeApi({ serviceStatus: async () => ({ state: "unreachable", reason: "network down" }) }));
      await store.checkService();
      expect(store.serviceStatus).toEqual({ state: "unreachable", reason: "network down" });
    });

    it("clears a recovered read-only connection error without hiding a failed change", async () => {
      const unreachable = { state: "unreachable" as const, reason: unreachableReason("http://service", "fetch failed") };
      let connected = false;
      const store = createStore(fakeApi({
        serviceStatus: async () => connected
          ? { state: "connected", serviceVersion: "0.1.0", supportedVersion: "0.1.0" }
          : unreachable,
      }));

      await store.checkService();
      store.error = unreachable.reason;
      connected = true;
      await store.checkService();
      expect(store.error).toBeNull();

      store.error = `${unreachable.reason} This change was not saved and will not be retried.`;
      await store.checkService();
      expect(store.error).toContain("not saved");
    });

    it("clears a stale connection error restored after the health check already recovered", async () => {
      const store = createStore(fakeApi());

      await store.checkService();
      store.error = unreachableReason("https://gander.example.test", "fetch failed");
      await store.checkService();

      expect(store.error).toBeNull();
    });

    it("shows cached mode immediately when refresh falls back while the service is down", async () => {
      let status: "connected" | "unreachable" = "connected";
      const store = createStore(fakeApi({
        refreshPr: async () => prView(),
        serviceStatus: async () => status === "connected"
          ? { state: "connected", serviceVersion: "0.1.0", supportedVersion: "0.1.0" }
          : { state: "unreachable", reason: "network down" },
      }));
      await store.loadRepos();
      await store.selectRepo("acme/atlas");
      await store.openPr(1);

      status = "unreachable";
      await store.refresh();
      expect(store.view?.files).toHaveLength(2);
      expect(store.serviceStatus).toEqual({ state: "unreachable", reason: "network down" });
    });

    it("clears connection banners after a fresh read and preserves unrelated errors", async () => {
      let cached = true;
      const store = createStore(fakeApi({
        refreshPr: async () => cached ? { ...prView(), serviceStateFresh: false } : prView(),
      }));
      await store.loadRepos();
      await store.selectRepo("acme/atlas");
      await store.openPr(1);

      store.error = STALE_SERVICE_DATA_WRITE_ERROR;
      await store.refresh();
      expect(store.error).toBe(STALE_SERVICE_DATA_WRITE_ERROR);

      cached = false;
      await store.refresh();
      expect(store.error).toBeNull();

      store.error = "Saved 1 of 2 checkoffs. The remaining 1 was not confirmed and will not be retried.";
      await store.refresh();
      expect(store.error).toContain("Saved 1 of 2");
    });
  });

  it("shows the message without Electron's IPC wrapper", () => {
    expect(readable("Error invoking remote method 'gander:listPrs': Error: The review service at http://x does not have GET /api/reviews/a%2Fb."))
      .toBe("The review service at http://x does not have GET /api/reviews/a%2Fb.");
    expect(readable("plain trouble")).toBe("plain trouble");
  });
});

it("does not let a slow old server status replace the selected repository's status", async () => {
  let release!: (status: { state: "unreachable"; reason: string }) => void;
  const slow = new Promise<{ state: "unreachable"; reason: string }>((resolve) => { release = resolve; });
  const store = createStore(fakeApi({ serviceStatus: async (repoId) => repoId === "old/atlas" ? slow : { state: "connected", serviceVersion: "0.10.0", supportedVersion: "0.10.0", serverName: "New" } }));
  store.targetRepoId = "old/atlas";
  const pending = store.checkService();
  store.targetRepoId = "new/atlas";
  await store.checkService();
  release({ state: "unreachable", reason: "Old server offline" });
  await pending;
  expect(store.serviceStatus).toMatchObject({ state: "connected", serverName: "New" });
});

it("discards an old server's delayed refresh after the server changes", async () => {
  let release!: (view: PrView) => void;
  const delayed = new Promise<PrView>((resolve) => { release = resolve; });
  let newServer = false;
  const store = createStore(fakeApi({
    openPr: async () => ({ ...prView(), reviewSessionId: newServer ? "B" : "A", notes: [] }),
    refreshPr: async () => delayed,
  }));
  await store.loadRepos(); await store.selectRepo("acme/atlas"); await store.openPr(1);
  const pending = store.refresh();
  newServer = true;
  await store.reloadReviewServer();
  expect(store.view?.reviewSessionId).toBe("B");
  release({ ...prView(["a.rb"]), reviewSessionId: "A" });
  await pending;
  expect(store.view?.reviewSessionId).toBe("B");
  expect(store.view?.files[0]!.checked).toBe(false);
});

it("replaces the list source on a server change even when reopening the review fails", async () => {
  const original = { ...prView().pr, reviewProgress: { done: 1, total: 2 } };
  const replacement = { ...prView().pr, reviewProgress: null };
  let delayed: Promise<PrListItem[]> | null = null;
  let newServer = false;
  let offline = false;
  const store = createStore(fakeApi({
    listPrs: async () => {
      if (!newServer) return delayed ?? [original];
      if (offline) throw new Error("Destination offline");
      return [replacement];
    },
    openPr: async () => {
      if (newServer) throw new Error("Cannot reopen review");
      return prView(["a.rb"]);
    },
  }));
  await store.selectRepo("acme/atlas");
  await store.openPr(1);
  expect(store.prs).toEqual([original]);
  const source = store.prsSourceGeneration;
  let resolve!: (prs: PrListItem[]) => void;
  delayed = new Promise((done) => { resolve = done; });
  const inFlight = store.refreshPrs();
  expect(store.prsLoading).toBe(true);

  newServer = offline = true;
  await store.reloadReviewServer();
  expect(store.prsSourceGeneration).toBeGreaterThan(source);
  expect(store.prs).toEqual([]);
  expect(store.prsError).toBe("Destination offline");
  expect(store.prsLoading).toBe(false);
  resolve([original]);
  await inFlight;
  expect(store.prs).toEqual([]);
  expect(store.prsError).toBe("Destination offline");
  expect(store.prsLoading).toBe(false);

  offline = false;
  await store.refreshPrs();
  expect(store.prs).toEqual([replacement]);
  expect(store.prsError).toBeNull();
  expect(store.prsLoading).toBe(false);
});

it("does not let a refresh response overwrite a later checkoff", async () => {
  let release!: (view: PrView) => void;
  const store = createStore(fakeApi({
    refreshPr: () => new Promise(resolve => { release = resolve; }),
  }));
  await store.selectRepo("acme/atlas");
  await store.openPr(1);
  const refresh = store.refresh();
  await store.setChecked("a.rb", true);
  release(prView());
  await refresh;
  expect(store.view?.files[0]?.checked).toBe(true);
});
