import { finishTrace } from "./finish-trace.js";
import { Inbox } from "./inbox.js";
import type { FinishInboxRequest, FinishInboxResult, InboxKey, InboxPreview, InboxRefresh } from "../inbox.js";
import type { FileCheckoff, PrFile } from "@gander/shared";
import { createHash, randomUUID } from "node:crypto";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell, type WebContents } from "electron";
import { hostname } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { type LocalView, type OpenTarget, type RepoEntry, type PrView, type UpdateNote } from "@gander/shared";
import { connectionIsFromEnvironment, loadConfig, saveConfig, resolveServiceConnection, type GanderConfig } from "./config.js";
import { parseOpenTarget } from "./cli.js";
import { createGitEngine, type GitEngine } from "./git.js";
import { checkGithubToken, getGithubAccount, getPullRequest, githubApiUrl, GithubApiError, pullRequestRepository, isPullRequestOpen, isRetryableGithubError, listOpenPrs, createGithubTokenResolver, setFileViewed } from "./github.js";
import { createGithubViewedQueue, GithubAccountMismatchError, type GithubAccount, type GithubViewedQueue } from "./github-viewed-queue.js";
import { startOpenServer } from "./open-socket.js";
import { openEndpoint } from "./open-endpoint.mjs";
import type { Reviewer, CheckoffResult } from "./review.js";
import { createServerRouting, withReviewSession } from "./server-routing.js";
import { registerServersIpc } from "./servers-ipc.js";
import { createServerChooser } from "./server-choice.js";
import { createRepositoryServers, type RepositoryServers } from "./repository-servers.js";
import { registerSettingsIpc } from "./settings-ipc.js";
import { buildMenuTemplate } from "./menu.js";
import { updateNativeWindowTheme, windowAppearance } from "./window-appearance.js";
import { revealWindow, windowIsHidden } from "./window-visibility.js";
import { linkedWorktreeLabel } from "./development-context.js";
import { createZoomController, type ZoomController } from "./zoom-controller.js";
import { watchLocalView, type LocalViewWatcher } from "./local-viewer.js";
import { loadUpdateController, supportsInPlaceUpdates, type UpdateController } from "./updates.js";
import { assertRepositoryRegistered, registerFromCheckout, repositoryFromLocalPath } from "./repository-registration.js";

// In a packaged build the name comes from productName, but in dev Electron falls back to
// the package name and the macOS app menu reads "@gander/app". Set it before ready so the
// menu, the About item, and userData all use the same name in both.
app.setName("Gander");

// Renderer debugging: with GANDER_DEBUG_PORT set, the window speaks CDP on that port, so
// DevTools — or a script driving Runtime.evaluate and Page.captureScreenshot — can inspect
// the running app's layout without rebuilding it. Never in a packaged build: the port has
// no auth and would expose the reviewer's window to anything on the machine.
const debugPort = process.env.GANDER_DEBUG_PORT;
if (debugPort && !app.isPackaged) app.commandLine.appendSwitch("remote-debugging-port", debugPort);

let zoomController: ZoomController;
const pendingFinishes = new Map<number, Promise<unknown>>();
const localWatchers = new Map<number, LocalViewWatcher>();
const localViews = new Map<number, LocalView>();
const localOpenGenerations = new Map<number, number>();
const worktreeOpenGenerations = new Map<number, number>();

function closeLocalView(senderId: number): void {
  localWatchers.get(senderId)?.close();
  localWatchers.delete(senderId);
  localViews.delete(senderId);
}

/** Invalidates any open still in flight for this window, so a superseded one discards its result. */
function nextLocalOpenGeneration(senderId: number, generations = localOpenGenerations): number {
  const generation = (generations.get(senderId) ?? 0) + 1;
  generations.set(senderId, generation);
  return generation;
}

// The renderer names the worktree on every read; only the one this window actually has
// open may be read through, whatever path arrives over IPC.
function requireOpenWorktree(senderId: number, path: string): void {
  if (localViews.get(senderId)?.worktree.path !== path) {
    throw new Error(`${path} is not the open local worktree`);
  }
}

async function bootstrap(): Promise<{ cfg: GanderConfig; git: GitEngine; githubViewedQueue: GithubViewedQueue; repositoryServers: RepositoryServers }> {
  const cfg = loadConfig();
  const repositoryServers = createRepositoryServers(cfg, createServerChooser(ipcMain, () => BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null));
  const git = createGitEngine(join(app.getPath("userData"), "clones"));
  // Resolve credentials lazily, for the repository in each operation. Settings changes
  // take effect immediately and an unavailable credential cannot prevent app startup.
  const credentials = createGithubTokenResolver();
  const accounts = new Map<string, GithubAccount>();
  async function accountForToken(token: string): Promise<GithubAccount> {
    const key = createHash("sha256").update(token).digest("hex");
    const cached = accounts.get(key);
    if (cached) return cached;
    const account = await getGithubAccount(token);
    accounts.set(key, account);
    return account;
  }
  const configHash = (token: string | undefined) => token ? createHash("sha256").update(token).digest("hex") : undefined;
  const activeAccounts = new Map<string, { configHash?: string; account: GithubAccount }>();
  async function withReviewAccount<T>(repoId: string, operation: (token: string) => Promise<T>): Promise<T> {
    const configToken = cfg.githubToken;
    return credentials.run(repoId, configToken, async (token) => {
      const account = await accountForToken(token);
      const result = await operation(token);
      // A refresh may finish after Settings changes. Only its own configuration
      // can make the account current or wake marks that belong to that account.
      if (cfg.githubToken === configToken) {
        activeAccounts.set(repoId, { configHash: configHash(configToken), account });
        githubViewedQueue.wakeAccount(account, repoId);
      }
      return result;
    });
  }
  async function withQueuedAccount<T>(job: { repoId?: string; account: GithubAccount }, operation: (token: string) => Promise<T>): Promise<T> {
    if (!job.repoId) throw new Error("Saved GitHub Viewed job has no repository");
    const repoId = job.repoId;
    const configToken = cfg.githubToken;
    let mismatch: GithubAccountMismatchError | undefined;
    let matchedAccount = false;
    try {
      return await credentials.run(repoId, configToken, async (token) => {
        const account = await accountForToken(token);
        if (account.apiUrl !== job.account.apiUrl || account.login !== job.account.login) {
          mismatch = new GithubAccountMismatchError(`Waiting for the GitHub account ${job.account.login} for ${repoId}`);
          throw mismatch;
        }
        matchedAccount = true;
        return operation(token);
      }, job.account);
    } catch (error) {
      // A revoked source and a valid credential for a different account still mean
      // the intended account is unavailable. An actual refusal for the intended
      // account, or a transient credential outage, must retain its error instead.
      if (mismatch && !matchedAccount && !isRetryableGithubError(error)) {
        if (cfg.githubToken !== configToken) return withQueuedAccount(job, operation);
        throw mismatch;
      }
      throw error;
    }
  }

  async function resolveQueuedRepository(job: { pullRequestId: string; account: GithubAccount }): Promise<string> {
    // Old queues have only a global PR node ID. Search registered repositories with
    // their own credentials, requiring the original account and a visible PR node.
    let transient: unknown;
    let mismatch: GithubAccountMismatchError | undefined;
    for (const { repoId } of cfg.repos) {
      try {
        return await withQueuedAccount({ ...job, repoId }, async (token) => {
          const repository = await pullRequestRepository(job.pullRequestId, token);
          if (!repository) throw new GithubApiError(`Saved PR is inaccessible using credentials for ${repoId}`, false, true);
          return repository;
        });
      } catch (error) {
        if (isRetryableGithubError(error)) transient = error;
        if (error instanceof GithubAccountMismatchError) mismatch = error;
      }
    }
    if (transient) throw transient;
    if (mismatch) throw mismatch;
    throw new Error("Could not locate the repository for a saved GitHub Viewed job. Restore its repository credentials and retry.");
  }
  const githubViewedQueue = createGithubViewedQueue({
    path: join(app.getPath("userData"), "github-viewed-queue.json"),
    resolveRepository: resolveQueuedRepository,
    send: (job) => withQueuedAccount(job, (token) => setFileViewed(job.pullRequestId, job.path, job.viewed, token)),
    pullRequestOpen: (job) => withQueuedAccount(job, async (token) => {
      // A null node may also mean this credential cannot see the PR. Keep the
      // mark until we know whether it is closed or the normal expiry is reached.
      if (!await pullRequestRepository(job.pullRequestId, token)) throw new GithubApiError("Saved PR is inaccessible", false, true);
      return isPullRequestOpen(job.pullRequestId, token);
    }),
    retryable: isRetryableGithubError,
    onStatus: (status) => {
      for (const window of BrowserWindow.getAllWindows()) {
        window.webContents.send("gander:githubViewedSyncStatus", status);
      }
    },
  });
  const requireRepo = (repoId: string): RepoEntry => {
    const entry = cfg.repos.find((r) => r.repoId === repoId);
    if (!entry) throw new Error(`Repo ${repoId} is not registered`);
    return entry;
  };
  const routing = createServerRouting(cfg, {
    git,
    listPrs: (repoId) => withReviewAccount(repoId, (token) => listOpenPrs(repoId, token)),
    getPr: (repoId, number) => withReviewAccount(repoId, (token) => getPullRequest(repoId, number, token)),
    enqueueFilesViewed: async (pullRequestId, paths, viewed, repoId) => {
      for (;;) {
        const configToken = cfg.githubToken;
        const known = activeAccounts.get(repoId);
        // Settings may have changed while the review stayed open. Resolve the
        // account for this PR before recording a durable mark under that account.
        const account = known && known.configHash === configHash(configToken) ? known.account
          : await withReviewAccount(repoId, async (token) => {
            if (!(await pullRequestRepository(pullRequestId, token))) {
              throw new GithubApiError(`Pull request is inaccessible for ${repoId}`, false, true);
            }
            return accountForToken(token);
          });
        if (cfg.githubToken !== configToken) continue;
        githubViewedQueue.enqueue(account, pullRequestId, paths, viewed, repoId);
        return;
      }
    },
    repoUrl: (repoId) => requireRepo(repoId).url,
    machine: hostname(),
  });

  const inbox = new Inbox({
    repos: () => cfg.repos, connection: repoId => resolveServiceConnection(cfg, repoId), serviceClient: repoId => routing(repoId).service,
    withToken: (repoId, operation) => credentials.run(repoId, cfg.githubToken, operation),
    credentialIdentity: () => configHash(process.env.GANDER_GITHUB_TOKEN ?? cfg.githubToken) ?? "",
    git, open: (key, revision, prepared, summary, viewer, stackPrs, credentialIdentity) => {
      if (viewer && credentialIdentity === (configHash(process.env.GANDER_GITHUB_TOKEN ?? cfg.githubToken) ?? "")) {
        const account = { login: viewer, apiUrl: githubApiUrl() };
        activeAccounts.set(key.repoId, { configHash: configHash(cfg.githubToken), account });
        githubViewedQueue.wakeAccount(account, key.repoId);
      }
      return viewOnServer(key.repoId, reviewer => reviewer.openVerifiedPr(key.repoId, key.prNumber, revision, prepared, summary, stackPrs));
    }, cachePath: join(app.getPath("userData"), "inbox-candidates.json"),
    terminal: async (key, pr, closedAs) => {
      const { reviewer, sessionId, serverKey } = routing(key.repoId);
      const view = await reviewer.retainedTerminalPr(key.repoId, pr, closedAs);
      return { ...view, reviewSessionId: sessionId, reviewServerKey: serverKey };
    },
    changed: snapshot => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("gander:inboxChanged", snapshot);
    },
  });
  let inboxActive = false;
  if (launchTarget === null && cfg.repos.length) {
    inboxActive = true;
    void inbox.refresh().catch(error => console.warn("Inbox refresh failed", String(error)));
  }
  function refreshInboxAfterWrite() {
    if (!inboxActive) return;
    inbox.invalidate();
    void inbox.refresh("service").catch(error => console.warn("Inbox refresh failed", String(error)));
  }

  const viewOnServer = async (repoId: string, action: (reviewer: Reviewer) => Promise<PrView>, expected?: string) => {
    const { result, sessionId, serverKey } = await withReviewSession(routing, repoId, action, expected);
    return { ...result, reviewSessionId: sessionId, reviewServerKey: serverKey };
  };
  const checkOnServer = async (repoId: string, action: (reviewer: Reviewer) => Promise<CheckoffResult>, expected: string) => {
    const { result, sessionId, serverKey } = await withReviewSession(routing, repoId, action, expected);
    refreshInboxAfterWrite();
    return { ...result, view: { ...result.view, reviewSessionId: sessionId, reviewServerKey: serverKey } };
  };
  const requireSession = (sessionId: unknown): string => {
    if (typeof sessionId !== "string") throw new Error("Reopen the review before making changes.");
    return sessionId;
  };

  ipcMain.handle("gander:listRepos", async () => cfg.repos);
  ipcMain.handle("gander:chooseLocalRepo", async (event, expectedRepoId?: string): Promise<RepoEntry | null> => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title: expectedRepoId === undefined ? "Open a Git repository" : `Locate a checkout for ${expectedRepoId}`,
      properties: ["openDirectory"],
    };
    const result = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    const selected = result.filePaths[0];
    if (result.canceled || !selected) return null;
    const entry = await repositoryFromLocalPath(git, selected, expectedRepoId);
    const existing = cfg.repos.find((repo) => repo.repoId === entry.repoId);
    if (existing) {
      Object.assign(existing, entry);
      entry.serverId = existing.serverId;
    } else {
      const assignment = await repositoryServers.assign(entry.repoId, entry.url);
      const concurrent = cfg.repos.find((repo) => repo.repoId === entry.repoId);
      if (concurrent) Object.assign(concurrent, entry);
      else cfg.repos.push({ ...entry, ...assignment });
      Object.assign(entry, concurrent ? { serverId: concurrent.serverId, serverSource: concurrent.serverSource } : assignment);
    }
    saveConfig(cfg);
    return entry;
  });
  ipcMain.handle("gander:removeRepo", async (_event, repoId: string): Promise<void> => {
    const index = cfg.repos.findIndex((repo) => repo.repoId === repoId);
    if (index === -1) throw new Error(`Repo ${repoId} is not registered`);
    cfg.repos.splice(index, 1);
    if (cfg.lastReview?.repoId === repoId) delete cfg.lastReview;
    saveConfig(cfg);
  });
  ipcMain.handle("gander:listWorktrees", async (_event, repoId: string) => {
    return git.listWorktrees(requireRepo(repoId).localPath);
  });
  ipcMain.handle("gander:openLocal", async (event, repoId: string, path: string) => {
    const senderId = event.sender.id;
    const generation = nextLocalOpenGeneration(senderId, worktreeOpenGenerations);
    const worktrees = await git.listWorktrees(requireRepo(repoId).localPath);
    const selected = worktrees.find((worktree) => worktree.path === path);
    if (!selected) throw new Error(`${path} is not a worktree of ${repoId}`);
    const view = await git.localView(selected.path);
    const watcher = await watchLocalView(git, selected.path, (update) => {
      if (event.sender.isDestroyed()) {
        closeLocalView(senderId);
        return;
      }
      if (update.view) localViews.set(senderId, update.view);
      event.sender.send("gander:localViewChanged", update);
    }, view);
    if (worktreeOpenGenerations.get(senderId) !== generation) {
      watcher.close();
      return view;
    }
    closeLocalView(senderId);
    localWatchers.set(senderId, watcher);
    localViews.set(senderId, view);
    event.sender.once("destroyed", () => closeLocalView(senderId));
    return view;
  });
  ipcMain.handle("gander:refreshLocal", async (event, path: string) => {
    requireOpenWorktree(event.sender.id, path);
    const view = await git.localView(path);
    localViews.set(event.sender.id, view);
    return view;
  });
  ipcMain.handle("gander:listLocalFiles", async (event, path: string, directory = "") => {
    requireOpenWorktree(event.sender.id, path);
    return git.listLocalFiles(path, directory);
  });
  ipcMain.handle("gander:localFile", async (event, path: string, filePath: string) => {
    requireOpenWorktree(event.sender.id, path);
    return git.localFile(path, filePath);
  });
  ipcMain.handle("gander:localImagePreview", async (event, path: string) => {
    const view = localViews.get(event.sender.id);
    if (!view) throw new Error("A local worktree must be open before previewing an image");
    const file = view.files.find((candidate) => candidate.path === path);
    if (!file) throw new Error(`${path} is not part of the local change`);
    return git.localImage(view.worktree.path, view.mergeBaseSha, path, file.basePath);
  });
  ipcMain.handle("gander:closeLocal", async (event) => {
    nextLocalOpenGeneration(event.sender.id, worktreeOpenGenerations);
    closeLocalView(event.sender.id);
  });
  ipcMain.handle("gander:listPrs", async (_e, repoId: string) => (await withReviewSession(routing, repoId, (reviewer) => reviewer.listPrsWithProgress(repoId))).result);
  ipcMain.handle("gander:serviceStatus", async (_e, repoId?: string) => {
    const session = routing(repoId);
    const [status, claimLost] = await Promise.all([
      session.service.status(),
      repoId === undefined ? false : repositoryServers.claimLost(repoId),
    ]);
    return { ...status, serverName: session.name, ...(claimLost ? { claimLost } : {}) };
  });
  ipcMain.handle("gander:githubViewedSyncStatus", async () => githubViewedQueue.status());
  ipcMain.handle("gander:retryGithubViewedSync", async () => githubViewedQueue.retryFailed());
  ipcMain.handle("gander:dismissGithubViewedSync", async () => githubViewedQueue.dismissFailed());
  ipcMain.handle("gander:lastReview", async () => cfg.lastReview ?? null);
  ipcMain.handle("gander:initialTarget", async () => launchTarget);
  ipcMain.handle("gander:cachedPr", (_event, repoId: string, n: number): PrView | null => {
    const { reviewer, sessionId, serverKey } = routing(repoId);
    const view = reviewer.cachedPr(repoId, n);
    return view && { ...view, reviewSessionId: sessionId, reviewServerKey: serverKey };
  });
  async function openReview(senderId: number, repoId: string, n: number): Promise<PrView> {
    const generation = nextLocalOpenGeneration(senderId);
    const view = await viewOnServer(repoId, (reviewer) => reviewer.openPr(repoId, n));
    if (localOpenGenerations.get(senderId) !== generation) return view;
    // Preserve the live local view when opening the PR fails. The renderer keeps showing
    // that context, so its watcher and validated file-reading state must remain usable too.
    closeLocalView(senderId);
    // Recorded only once the open succeeded, so a pull request that fails to open
    // is not the one the app tries again on every launch.
    cfg.lastReview = { repoId, prNumber: n };
    saveConfig(cfg);
    if (inboxActive) inbox.prepareAfter(repoId, cfg.lastReview);
    return view;
  }
  ipcMain.handle("gander:openPr", (event, repoId: string, n: number) => openReview(event.sender.id, repoId, n));
  ipcMain.handle("gander:inboxSnapshot", () => { inboxActive = true; return inbox.hydrate().catch(() => inbox.snapshot()); });
  ipcMain.handle("gander:refreshInbox", (_event, kind?: InboxRefresh) => { inboxActive = true; return inbox.refresh(kind); });
  function recordInboxOpen(senderId: number, generation: number, key: InboxKey, scope?: string) {
    if (localOpenGenerations.get(senderId) !== generation) return;
    cfg.lastReview = key;
    saveConfig(cfg);
    inbox.prepareAfter(scope, key);
  }
  function sendInboxPreview(sender: WebContents, generation: number, previewId?: number, publishList = false) {
    return ({ key, view }: InboxPreview) => {
      if (previewId === undefined || sender.isDestroyed() || localOpenGenerations.get(sender.id) !== generation) return;
      const { reviewer, sessionId, serverKey } = routing(key.repoId);
      const cached = reviewer.cachedPr(key.repoId, key.prNumber);
      const saved = cached && !cached.closedAs && (cached.reviewHeadSha ?? cached.pr.headSha) === view.pr.headSha && cached.pr.baseSha === view.pr.baseSha ? cached : view;
      // Startup may have found a saved candidate before the renderer's own initial
      // snapshot request returns. Deliver the list before its first review.
      if (publishList) sender.send("gander:inboxChanged", inbox.snapshot());
      sender.send("gander:inboxPreview", previewId, { key, view: { ...saved, serviceStateFresh: false, reviewSessionId: sessionId, reviewServerKey: serverKey } });
    };
  }
  ipcMain.handle("gander:openInboxPr", async (event, key: InboxKey, scope?: string, previewId?: number) => {
    inboxActive = true;
    const generation = nextLocalOpenGeneration(event.sender.id);
    const view = await inbox.openPr(key, sendInboxPreview(event.sender, generation, previewId));
    recordInboxOpen(event.sender.id, generation, key, scope);
    return view;
  });
  ipcMain.handle("gander:openInboxCandidate", async (event, scope?: string, after?: InboxKey, previewId?: number) => {
    inboxActive = true;
    const generation = nextLocalOpenGeneration(event.sender.id);
    const result = await inbox.openCandidate({ scope, after }, sendInboxPreview(event.sender, generation, previewId, true));
    if (result && localOpenGenerations.get(event.sender.id) === generation && !event.sender.isDestroyed()) event.sender.send("gander:inboxChanged", inbox.snapshot());
    if (result) recordInboxOpen(event.sender.id, generation, result.key, scope);
    return result;
  });
  ipcMain.handle("gander:finishInbox", async (event, request: FinishInboxRequest, previewId?: number): Promise<FinishInboxResult> => {
    const { key, scope } = request;
    const traceKey = `${key.repoId}#${key.prNumber}`;
    finishTrace("ipc.start", traceKey);
    const generation = nextLocalOpenGeneration(event.sender.id);
    const senderId = event.sender.id;
    if (pendingFinishes.has(senderId)) throw new Error("A review is already being finished.");
    const write = withReviewSession(routing, key.repoId,
      reviewer => reviewer.finishReview(request), requireSession(request.reviewSessionId));
    pendingFinishes.set(senderId, write);
    // Start the next live check and preview while the current review is being saved.
    // The next view remains read only until both operations have succeeded.
    const approved = write.then(() => {
      if (localOpenGenerations.get(senderId) !== generation) throw new Error("Next review superseded.");
    });
    // The candidate search can take longer than the write. Attach a rejection handler
    // immediately; opening still awaits its actual result.
    void approved.catch(() => {});
    const preview = sendInboxPreview(event.sender, generation, previewId);
    const nextRead = (request.nextKey
      ? inbox.openNamedCandidate(request.nextKey, preview, approved)
      : request.openNext === false ? Promise.resolve(null) : inbox.openCandidate({ scope, after: key }, preview, approved))
      .then(next => ({ next }), error => ({ next: null, nextError: (error as Error).message }));
    let finished;
    try { ({ result: finished } = await write); }
    finally { pendingFinishes.delete(senderId); }
    finishTrace("ipc.finish.end", traceKey);
    if (finished) inbox.applyEntry(finished);
    else if (request.files.length === 0) inbox.applyLegacyFinish(key, request.headSha, request.baseSha);
    void inbox.refresh("service").catch(error => console.warn("Inbox refresh failed", String(error)));
    if (localOpenGenerations.get(senderId) !== generation) return { finished, next: null };
    const result = await nextRead;
    if (result.next) recordInboxOpen(senderId, generation, result.next.key, scope);
    finishTrace("ipc.send", traceKey);
    return { finished, ...result };
  });
  ipcMain.handle("gander:reopenInbox", async (_e, key: InboxKey, sessionId: string, expectedReviewVersion: number): Promise<void> => {
    if (!Number.isSafeInteger(expectedReviewVersion) || expectedReviewVersion < 0) throw new Error("Invalid review version.");
    try {
      const { result } = await withReviewSession(routing, key.repoId, reviewer => reviewer.reopenReview(key.repoId, key.prNumber, expectedReviewVersion), requireSession(sessionId));
      inbox.applyEntry(result);
    } finally { refreshInboxAfterWrite(); }
  });
  ipcMain.handle("gander:refreshPr", async (_e, repoId: string, n: number, sessionId?: string) => viewOnServer(repoId, (reviewer) => reviewer.refreshPr(repoId, n), sessionId));
  ipcMain.handle("gander:setChecked", async (_e, repoId: string, n: number, path: string, checked: boolean, sessionId: string, displayed?: PrFile[]) => checkOnServer(repoId, (reviewer) => reviewer.setChecked(repoId, n, path, checked, displayed), requireSession(sessionId)));
  ipcMain.handle("gander:reviewedSnapshot", async (_e, repoId: string, n: number, path: string, sessionId: string, displayed?: FileCheckoff) => (await withReviewSession(routing, repoId, (reviewer) => reviewer.reviewedSnapshot(repoId, n, path, displayed), requireSession(sessionId))).result);
  ipcMain.handle("gander:imagePreview", async (_e, repoId: string, n: number, path: string, sessionId: string, displayed?: Pick<PrFile, "baseHash" | "headHash">) => (await withReviewSession(routing, repoId, (reviewer) => reviewer.imagePreview(repoId, n, path, displayed), requireSession(sessionId))).result);
  type CapturedDraft = {
    repoId: string;
    prNumber: number;
    serverKey: string;
    anchor: ReturnType<Reviewer["captureNote"]>;
    saving: boolean;
  };
  // The local draft is anchored to the revision and server it was captured on,
  // even if the window closes before the text is submitted.
  const draftsPath = join(app.getPath("userData"), "note-draft-anchors.json");
  const drafts = new Map<string, CapturedDraft>(existsSync(draftsPath)
    ? JSON.parse(readFileSync(draftsPath, "utf8")) as [string, CapturedDraft][] : []);
  function persistDrafts(): void {
    const temporary = `${draftsPath}.tmp`;
    writeFileSync(temporary, JSON.stringify([...drafts].map(([id, draft]) => [id, { ...draft, saving: false }])), { mode: 0o600 });
    renameSync(temporary, draftsPath);
  }
  const serverChanged = "This repository's review server changed. Return to the draft's server to save it.";
  ipcMain.handle("gander:captureNoteDraft", (event, repoId: string, prNumber: number,
    target: { path: string | null; line: number | null }, expectedHead: string, sessionId: string) => {
    const session = routing(repoId);
    if (session.sessionId !== requireSession(sessionId)) throw new Error(serverChanged);
    if ((target.path !== null && typeof target.path !== "string")
      || (target.line !== null && (!Number.isSafeInteger(target.line) || target.line < 1))) {
      throw new Error("Invalid note target.");
    }
    const anchor = session.reviewer.captureNote(repoId, prNumber, { path: target.path, line: target.line });
    if (anchor.headSha !== expectedHead) throw new Error("The displayed revision changed. Open the note again.");
    const id = randomUUID();
    drafts.set(id, { repoId, prNumber, serverKey: session.serverKey, anchor, saving: false });
    persistDrafts();
    return id;
  });
  ipcMain.handle("gander:discardNoteDraft", (_event, id: string) => {
    if (drafts.delete(id)) persistDrafts();
  });
  ipcMain.handle("gander:saveNoteDraft", async (_event, id: string, text: string, sessionId: string): Promise<PrView | null> => {
    const draft = drafts.get(id);
    if (!draft || draft.saving) throw new Error("This note draft is unavailable.");
    const { repoId, serverKey } = draft;
    const expected = requireSession(sessionId);
    function requireDestination() {
      const current = routing(repoId);
      if (current.serverKey !== serverKey || current.sessionId !== expected) throw new Error(serverChanged);
      return current;
    }
    const { reviewer } = requireDestination();
    draft.saving = true;
    try {
      const view = await reviewer.addNote(draft.repoId, draft.prNumber, { ...draft.anchor, text }, requireDestination);
      drafts.delete(id);
      persistDrafts();
      refreshInboxAfterWrite();
      // The original server has acknowledged the write. A reassignment during
      // the request can suppress the view update without turning it into a retry.
      if (!cfg.repos.some((repo) => repo.repoId === draft.repoId) || routing(draft.repoId).sessionId !== expected) return null;
      return { ...view, reviewSessionId: expected, reviewServerKey: draft.serverKey };
    } finally {
      draft.saving = false;
    }
  });
  ipcMain.handle("gander:updateNote", async (_e, repoId: string, n: number, id: number, input: UpdateNote, sessionId: string) => {
    const view = await viewOnServer(repoId, reviewer => reviewer.updateNote(repoId, n, id, input), requireSession(sessionId));
    refreshInboxAfterWrite();
    return view;
  });
  ipcMain.handle("gander:deleteNote", async (_e, repoId: string, n: number, id: number, sessionId: string) => {
    const view = await viewOnServer(repoId, reviewer => reviewer.deleteNote(repoId, n, id), requireSession(sessionId));
    refreshInboxAfterWrite();
    return view;
  });
  ipcMain.handle("gander:setCheckedMany", async (_e, repoId: string, n: number, paths: string[], checked: boolean, sessionId: string, displayed?: PrFile[]) => checkOnServer(repoId, (reviewer) => reviewer.setCheckedMany(repoId, n, paths, checked, displayed), requireSession(sessionId)));
  // Connection is deliberately not part of the settings document: that document is
  // editable as JSON in the app, and the token does not belong on screen in a text editor.
  registerServersIpc(ipcMain, cfg, saveConfig, () => {
    refreshInboxAfterWrite();
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("gander:serversChanged");
  }, repositoryServers);
  ipcMain.handle("gander:setGithubToken", async (_e, token: string) => {
    const trimmed = token.trim();
    // Emptying it restores repository-specific credential lookup.
    if (trimmed === "") {
      delete cfg.githubToken;
      credentials.clear();
      accounts.clear();
      activeAccounts.clear();
      saveConfig(cfg);
      githubViewedQueue.retryFailed();
      return { ok: true as const, login: "" };
    }
    const result = await checkGithubToken(trimmed);
    if (!result.ok) return result;
    cfg.githubToken = trimmed;
    credentials.clear();
    accounts.clear();
    activeAccounts.clear();
    saveConfig(cfg);
    githubViewedQueue.retryFailed();
    return result;
  });
  zoomController = createZoomController(cfg, () => BrowserWindow.getAllWindows());
  ipcMain.handle("gander:getZoomLevel", async () => zoomController.current());
  ipcMain.handle("gander:setZoomLevel", async (_event, level: number) => zoomController.set(level));

  registerSettingsIpc(ipcMain, cfg, saveConfig, (settings) => {
    updateNativeWindowTheme(process.platform, BrowserWindow.getAllWindows(), settings.workbench.colorTheme);
    zoomController.apply(settings.window.zoomLevel);
  });

  githubViewedQueue.start();
  return { cfg, git, githubViewedQueue, repositoryServers };
}

function installMenu(updates: UpdateController | null): void {
  const openSettings = (): void => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    win?.webContents.send("gander:openSettings");
  };
  const template = buildMenuTemplate(process.platform, app.name, {
    openSettings,
    setZoom: zoomController.set,
    currentZoom: zoomController.current,
    checkForUpdates: updates?.checkManually,
    command: (id) => (BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0])?.webContents.send("gander:command", id),
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function initializeUpdates(): Promise<UpdateController | null> {
  const updateConfigExists = existsSync(join(process.resourcesPath, "app-update.yml"));
  if (!supportsInPlaceUpdates(app.isPackaged, process.platform, process.env.APPIMAGE, updateConfigExists)) return null;

  try {
    return await loadUpdateController({
      currentVersion: () => app.getVersion(),
      showUpToDate: async (version) => {
        await dialog.showMessageBox({
          type: "info",
          title: "Gander is up to date",
          message: `Gander ${version} is the latest version.`,
        });
      },
      confirmRestart: async (version) => {
        const result = await dialog.showMessageBox({
          type: "info",
          title: "Gander update ready",
          message: `Gander ${version} has been downloaded.`,
          detail: "Restart Gander now to install it, or choose Later to keep reviewing.",
          buttons: ["Restart and Install", "Later"],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        return result.response === 0;
      },
      showError: (message) => dialog.showErrorBox("Gander update failed", message),
    });
  } catch (error) {
    console.error("Gander could not initialize updates:", error);
    return null;
  }
}

async function createWindow(cfg: GanderConfig): Promise<void> {
  // electron-vite sets this only while its live renderer server is running. Packaged,
  // unsigned, and E2E builds load the built renderer and retain the release identity.
  const isDevelopment = process.env.ELECTRON_RENDERER_URL !== undefined;
  const worktreeLabel = isDevelopment ? await linkedWorktreeLabel(process.cwd()) : null;
  const appearance = windowAppearance(
    process.platform,
    cfg.settings.workbench.colorTheme,
    isDevelopment,
    worktreeLabel,
  );
  const hidden = windowIsHidden();
  // Lives outside the bundle so it survives electron-vite's build untouched. The path is
  // relative to out/main/, which is where this file runs from in dev and after a build alike.
  const appIcon = nativeImage.createFromPath(join(import.meta.dirname, "../../resources", appearance.iconFilename));
  const win = new BrowserWindow({
    width: 1360, height: 860,
    ...appearance.windowOptions,
    ...(hidden ? { show: false, skipTaskbar: true } : {}),
    // Ignored on macOS, where the dock icon comes from the bundle — app.dock.setIcon covers that.
    icon: appIcon,
    // sandbox: false — our preload output is an ES module (index.mjs, from "type": "module");
    // Electron's default sandboxed preload context cannot load ESM, so window.gander would
    // silently never be defined. contextIsolation stays at its secure default and
    // nodeIntegration is not enabled.
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.mjs"),
      sandbox: false,
      additionalArguments: [...appearance.preloadArguments, ...(process.env.GANDER_E2E === "1" && process.env.GANDER_E2E_TIMING ? [`--gander-e2e-process-start=${Math.round(Date.now() - process.uptime() * 1000)}`] : [])],
    },
  });
  // On macOS the web content paints beneath the traffic lights. Reveal only the themed
  // first frame so the system never exposes its default light backing surface.
  if (process.platform === "darwin" && !hidden) win.once("ready-to-show", () => win.show());
  if (hidden) app.dock?.hide();
  // Unpackaged runs show Electron's own icon in the dock; this is the only way to override it.
  if (!hidden && !appIcon.isEmpty()) app.dock?.setIcon(appIcon);
  // The renderer's whole input is arbitrary repo content — Monaco link-detects URLs inside
  // reviewed files — so a window this preload is attached to must never be allowed to
  // navigate away or spawn a same-preload child window. Electron would otherwise carry the
  // `window.gander` bridge (git + GitHub + service client) to whatever page loads next.
  win.on("close", event => {
    const pending = pendingFinishes.get(win.webContents.id);
    if (!pending) return;
    event.preventDefault();
    void pending.then(() => { if (!win.isDestroyed()) win.close(); }, () => {});
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event) => {
    event.preventDefault();
  });

  // Applied on every load, not just the first: Chromium resets zoom per navigation,
  // and the dev server reloads the renderer on every edit.
  win.webContents.on("did-finish-load", () => win.webContents.setZoomLevel(cfg.settings.window.zoomLevel));

  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else win.loadFile(join(import.meta.dirname, "../renderer/index.html"));
}

function socketPath(): string {
  // process-compose passes the per-checkout path outport computed. A launch without it —
  // a packaged app, for example — derives its endpoint from its own user data directory.
  return process.env.GANDER_APP_SOCKET || openEndpoint(app.getPath("userData"));
}

function deliver(target: OpenTarget): void {
  const win = BrowserWindow.getAllWindows()[0];
  if (win === undefined) return;
  revealWindow(win);
  win.webContents.send("gander:openTarget", target);
}

// What this launch was asked to open. Parsed before anything starts, so a failure is a
// message on stderr rather than a window opened on the wrong review.
let launchTarget: OpenTarget | null = null;
try {
  launchTarget = parseOpenTarget(process.argv.slice(1));
} catch (err) {
  console.error((err as Error).message);
  app.exit(2);
}

app.whenReady().then(async () => {
  let cfg: GanderConfig;
  let git: GitEngine;
  let githubViewedQueue: GithubViewedQueue;
  let repositoryServers: RepositoryServers;
  try {
    ({ cfg, git, githubViewedQueue, repositoryServers } = await bootstrap());
    if (launchTarget !== null) assertRepositoryRegistered(cfg.repos, launchTarget.repoId);
  } catch (err) {
    dialog.showErrorBox("Gander failed to start", (err as Error).message);
    app.exit(1);
    return;
  }
  await createWindow(cfg);
  const updates = await initializeUpdates();
  installMenu(updates);
  updates?.checkAtStartup();
  app.on("will-quit", () => githubViewedQueue.stop());

  try {
    const stop = await startOpenServer({
      socketPath: socketPath(),
      onTarget: async (target, from) => {
        // An agent that just pushed a branch should not need the reviewer to click through
        // a folder dialog first. The request carries the checkout it came from, which is
        // the same evidence the picker collects.
        const added = await registerFromCheckout(git, () => cfg.repos, target.repoId, from, async (entry) => {
          Object.assign(entry, await repositoryServers.assign(entry.repoId, entry.url));
        });
        if (added !== null) saveConfig(cfg);
        deliver(target);
      },
    });
    app.on("will-quit", stop);
  } catch (err) {
    // Losing the socket costs `bin/gander`, not the app. Reviewing by hand still works.
    console.error(`Could not listen for open requests: ${(err as Error).message}`);
  }
});
app.on("before-quit", event => {
  if (!pendingFinishes.size) return;
  event.preventDefault();
  void Promise.all([...pendingFinishes.values()]).then(() => app.quit(), () => {});
});
app.on("window-all-closed", () => app.quit());
