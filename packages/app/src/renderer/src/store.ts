import type { FinishInboxRequest, InboxKey, InboxPreview } from "../../inbox.js";
import type { NoteTarget } from "./selection.js";
import { reactive, ref } from "vue";
import { isUnreachableReason } from "@gander/shared";
import { isReviewConnectionError, OUTDATED_TERMINAL_DIFF, STALE_SERVICE_DATA_WRITE_ERROR, UNSAVED_CHANGE } from "../../service-errors.js";
import type { ChangedFile, LocalFile, LocalFileEntry, LocalView, LocalWorktree, NoteState, OpenTarget, PrFile, PrListItem, PrSummary, PrView, RepoEntry } from "@gander/shared";
import type { GanderApi } from "./api.js";
import type { GithubViewedSyncStatus, ImagePreview, ServiceStatus } from "../../api.js";
import { parentDirectory } from "./paths.js";
import { lastPath } from "./resume.js";
import { buildTree, type TreeNode } from "./tree.js";

export interface Store {
  repos: RepoEntry[];
  prs: PrListItem[];
  prsLoading: boolean;
  /** Changes when either the repository or its review server changes. */
  prsSourceGeneration: number;
  /**
   * Why the latest pull request list request failed, even when the previous list is retained.
   *
   * An empty list is otherwise ambiguous: a repository with nothing open and a repository
   * GitHub would not answer for look identical, and the sidebar states the first as fact.
   */
  prsError: string | null;
  worktrees: LocalWorktree[];
  currentRepoId: string | null;
  /** Repository the workbench modes operate on, independent of whichever view is loaded. */
  targetRepoId: string | null;
  /** Worktree Explorer and Current Diff return to after visiting a pull request. */
  targetWorktreePath: string | null;
  /** Pull request the Pull Requests mode returns to after visiting a local worktree. */
  selectedPrNumber: number | null;
  openingPrNumber: number | null;
  /** Immediate, non-authoritative navigation target while live verification runs. */
  inboxPreview: { key: InboxKey; pr: PrSummary } | null;
  view: PrView | null;
  localView: LocalView | null;
  selectedPath: string | null;
  localFiles: LocalFileEntry[];
  /** Directories whose immediate children Explorer has loaded for the selected worktree. */
  loadedLocalDirectories: string[];
  localFile: LocalFile | null;
  localSurface: "explorer" | "changes";
  error: string | null;
  /** Reachability and compatibility from the service's version handshake. */
  serviceStatus: ServiceStatus;
  /** Durable background work that mirrors Gander checkoffs to GitHub Viewed state. */
  githubViewedSync: GithubViewedSyncStatus;
  /** When the pull request was last fetched from origin, as an ISO string. */
  lastFetchAt: string | null;
  /** True while a long-running main-process action is in flight. Not for setChecked/setCheckedMany — those are near-instant and shouldn't flicker a "busy" indicator. */
  busy: boolean;
  writingReview: boolean;
  finishInbox(request: FinishInboxRequest): Promise<boolean>;
  /** Takes back the finish on the open review. Its ticks and notes stay as they are. */
  reopenReview(expectedReviewVersion: number): Promise<void>;
  loadRepos(): Promise<void>;
  loadGithubViewedSync(): Promise<void>;
  /** Send the failed GitHub Viewed marks again. */
  retryGithubViewedSync(): Promise<void>;
  /** Give up on the failed GitHub Viewed marks; the Gander review already holds them. */
  dismissGithubViewedSync(): Promise<void>;
  checkService(): Promise<void>;
  dismissError(): void;
  /** Reopen the pull request that was open when the app last closed. */
  restoreLastReview(): Promise<void>;
  chooseLocalRepo(expectedRepoId?: string): Promise<boolean>;
  removeRepo(repoId: string): Promise<void>;
  /** Open what the command line asked for: a repository, and its pull request when one was named. */
  openTarget(target: OpenTarget): Promise<void>;
  selectRepo(repoId: string): Promise<void>;
  openPr(prNumber: number): Promise<void>;
  openInbox(key?: InboxKey, scope?: string, after?: InboxKey, summary?: PrSummary): Promise<void>;
  leaveReview(): void;
  openLocal(path: string): Promise<void>;
  loadLocalDirectory(directory: string): Promise<void>;
  showLocalSurface(surface: "explorer" | "changes"): void;
  refresh(canApply?: () => boolean): Promise<void>;
  reloadReviewServer(): Promise<void>;
  /** The reviewer pressing Fetch origin: same work as refresh, but it clears a stale error. */
  fetchNow(): Promise<void>;
  /**
   * Re-asks GitHub which pull requests are open on the target repository.
   *
   * The list arrives once, when a repository becomes the target. A pull request opened
   * after that — in a browser, by an agent, by `gh pr create` — never appears, and there is
   * nothing in the workbench to ask again with, so the reviewer is left with a list that
   * quietly disagrees with GitHub.
   */
  refreshPrs(): Promise<void>;
  setChecked(path: string, checked: boolean): Promise<void>;
  setCheckedMany(paths: string[], checked: boolean): Promise<void>;
  reviewedSnapshot(path: string): Promise<string | null>;
  imagePreview(path: string): Promise<ImagePreview | null>;
  captureNoteDraft(target: NoteTarget): Promise<string | null>;
  saveNoteDraft(id: string, text: string): Promise<boolean>;
  updateNote(id: number, input: { text?: string; state?: NoteState }): Promise<void>;
  deleteNote(id: number): Promise<void>;
  select(path: string): void;
  files(): ChangedFile[];
  isLocal(): boolean;
  progress(): { done: number; total: number };
}

/**
 * The message without Electron's plumbing in front of it.
 *
 * An error thrown in the main process arrives wrapped: "Error invoking remote method
 * 'gander:listPrs': Error: ...". That tells the reviewer which IPC channel failed, in a
 * banner whose only job is to say what went wrong.
 */
export function readable(message: string): string {
  return message
    .replace(/^Error invoking remote method '[^']*':\s*/, "")
    .replace(/^(?:Error|TypeError):\s*/, "");
}

/** The file to land on: the one asked for, else the first unread one as the tree draws them. */
function landOn(files: PrFile[], wanted: string | null | undefined): string | null {
  if (wanted && files.some(file => file.path === wanted)) return wanted;
  const walk = (nodes: TreeNode[]): string[] => nodes.flatMap(node => node.type === "file" ? [node.file.path] : walk(node.children));
  const drawn = walk(buildTree(files));
  const unread = new Set(files.filter(file => !file.checked).map(file => file.path));
  return drawn.find(path => unread.has(path)) ?? drawn[0] ?? null;
}

export function createStore(api: GanderApi): Store {
  let localFileRequest = 0;
  let localContextGeneration = 0;
  let checkoffGeneration = 0;
  let targetContextRequest = 0;
  let contextsRepo: string | null = null;
  let inboxContexts = false;
  let serviceStatusRequest = 0;
  const busyActions = ref(0);
  const reviewWrites = ref(0);
  let explorerMutation = Promise.resolve();

  // The queue republishes its status whenever it does anything, so the same failure
  // arrives again and again. The banner announces a failure once; after that the status
  // bar carries it, and dismissing the banner keeps it dismissed.
  let announcedSyncFailure: string | null = null;
  function applyGithubViewedSync(status: GithubViewedSyncStatus): void {
    const previousMessage = store.githubViewedSync.message;
    store.githubViewedSync = status;
    if (status.failed > 0 && status.message) {
      if (status.message !== announcedSyncFailure) store.error = status.message;
      announcedSyncFailure = status.message;
      return;
    }
    announcedSyncFailure = null;
    if (previousMessage !== null && store.error === previousMessage) store.error = null;
  }

  function syncCurrentProgress(): void {
    if (!store.view || store.currentRepoId !== store.targetRepoId) return;
    const item = store.prs.find((pr) => pr.number === store.view?.pr.number);
    if (!item) return;
    const done = store.view.files.filter((file) => file.checked).length;
    // Once progress exists, an explicit un-check remains progress: the retained
    // snapshot means this review has begun even when its current count returns to zero.
    if (item.reviewProgress !== null || done > 0 || store.view.files.some((file) => file.changedSince)) {
      item.reviewProgress = { done, total: store.view.files.length };
    }
  }
  const store: Store = reactive({
    repos: [],
    prs: [],
    prsLoading: false,
    prsSourceGeneration: 0,
    prsError: null,
    worktrees: [],
    currentRepoId: null,
    targetRepoId: null,
    targetWorktreePath: null,
    selectedPrNumber: null,
    openingPrNumber: null,
    inboxPreview: null,
    view: null,
    localView: null,
    selectedPath: null,
    localFiles: [],
    loadedLocalDirectories: [],
    localFile: null,
    localSurface: "explorer",
    error: null,
    serviceStatus: { state: "unreachable", reason: "Checking the Gander service…" },
    githubViewedSync: { pending: 0, failed: 0, message: null },
    lastFetchAt: null,
    get writingReview() { return reviewWrites.value > 0; },
    get busy() { return busyActions.value > 0 || this.openingPrNumber !== null; },

    async loadRepos() {
      await guard(async () => {
        store.repos = await api.listRepos();
      });
    },
    async loadGithubViewedSync() {
      applyGithubViewedSync(await api.githubViewedSyncStatus());
    },
    async retryGithubViewedSync() {
      await api.retryGithubViewedSync();
    },
    async dismissGithubViewedSync() {
      await api.dismissGithubViewedSync();
    },
    async checkService() {
      const request = ++serviceStatusRequest;
      const repoId = store.currentRepoId ?? store.targetRepoId ?? undefined;
      const status = await api.serviceStatus(repoId);
      if (request !== serviceStatusRequest || repoId !== (store.currentRepoId ?? store.targetRepoId ?? undefined)) return;
      const previous = store.serviceStatus;
      store.serviceStatus = status;
      // A read can fail during launch and leave exactly the health-check reason in the
      // banner. Opening a large local checkout can outlive the health poll that recovers,
      // then restore that old reason after the status is already connected; recognize the
      // health-check sentence as well as the immediately previous reason. Failed writes use
      // a different sentence with their no-retry consequence and deliberately stay visible.
      if (store.view?.serviceStateFresh !== false
        && (store.serviceStatus.state === "connected" || store.serviceStatus.state === "newer")
        && ((previous.state === "unreachable" && store.error === previous.reason)
          || (isUnreachableReason(store.error ?? "")
            && !store.error?.includes(UNSAVED_CHANGE)))) {
        store.error = null;
      }
    },
    dismissError() {
      store.error = null;
    },
    async restoreLastReview() {
      const last = await api.lastReview();
      if (!last) return;
      // A repository can be removed from the config, or a pull request merged and its
      // refs gone, between one launch and the next. Neither is an error worth a banner
      // on startup — the app just opens on the empty state instead.
      if (!store.repos.some((r) => r.repoId === last.repoId)) return;
      await store.selectRepo(last.repoId);
      if (store.error) { store.error = null; return; }
      await store.openPr(last.prNumber);
      if (store.error) store.error = null;
    },
    async chooseLocalRepo(expectedRepoId) {
      let chosen = false;
      await userAction(() => withBusy(() => guard(async () => {
        const entry = await api.chooseLocalRepo(expectedRepoId);
        if (!entry) return;
        chosen = true;
        store.repos = await api.listRepos();
        await activateRepo(entry.repoId);
        store.selectedPrNumber = null;
      })));
      return chosen;
    },
    async removeRepo(repoId) {
      await userAction(() => withBusy(() => guard(async () => {
        await api.removeRepo(repoId);
        if (store.targetRepoId === repoId) {
          await clearLoadedView();
          store.targetRepoId = null;
          store.targetWorktreePath = null;
          store.selectedPrNumber = null;
          clearPrSource(false);
          store.worktrees = [];
        }
        store.repos = await api.listRepos();
      })));
    },
    async openTarget(target: OpenTarget) {
      await userAction(() => withBusy(() => guard(async () => {
        // bin/gander can register a repository as it opens one, which happens in the main
        // process after this list was last read. Re-read before refusing, or the first
        // open of a checkout the app has not seen always fails.
        if (!store.repos.some((r) => r.repoId === target.repoId)) store.repos = await api.listRepos();
        if (!store.repos.some((r) => r.repoId === target.repoId)) {
          throw new Error(`${target.repoId} is not registered. Open one of its checkout folders first.`);
        }
        // The bodies of selectRepo and openPr, called without their busy wrappers: nesting
        // those would clear the busy flag halfway through this one.
        await activateRepo(target.repoId);
        if (target.prNumber === null) return;
        // Taken after activateRepo, not before: switching repositories clears the loaded
        // view, which bumps the counter, and a generation read earlier would then look
        // superseded by this call's own work — leaving the repository open and the pull
        // request never opened.
        await applyOpenedPr(target.repoId, target.prNumber, ++localContextGeneration);
      })));
    },
    async selectRepo(repoId: string) {
      await userAction(() => withBusy(() => guard(() => activateRepo(repoId))));
    },
    leaveReview() {
      localContextGeneration++;
      store.openingPrNumber = null;
      store.view = null;
      store.inboxPreview = null;
      store.selectedPrNumber = null;
      store.selectedPath = null;
    },
    async openInbox(key, scope, after, summary) {
      if (key && summary) {
        await userAction(() => guard(async () => {
          const generation = ++localContextGeneration;
          const sameReview = store.currentRepoId === key.repoId && store.view?.pr.number === key.prNumber;
          const previousPath = sameReview ? store.selectedPath : lastPath(key);
          if (store.targetRepoId !== key.repoId) {
            clearPrSource(true);
            store.worktrees = [];
            store.targetWorktreePath = null;
          }
          inboxContexts = true;
          store.inboxPreview = { key, pr: summary };
          store.currentRepoId = key.repoId;
          store.targetRepoId = key.repoId;
          store.selectedPrNumber = key.prNumber;
          store.openingPrNumber = key.prNumber;
          store.localView = null;
          if (sameReview && store.view) store.view = { ...store.view, serviceStateFresh: false };
          else { store.view = null; store.selectedPath = null; }
          // Start the saved and authoritative reads together. Only the latter can
          // unlock writes, and an older click must never replace the current one.
          let preparedArrived = false;
          void api.cachedPr(key.repoId, key.prNumber).then(cached => {
            if (!cached || preparedArrived || generation !== localContextGeneration || store.openingPrNumber === null) return;
            store.view = { ...cached, serviceStateFresh: false };
            store.selectedPath = landOn(cached.files, previousPath);
          }, () => { /* The verified read reports failures. */ });
          try {
            const unsubscribe = watchInboxPreview(generation, () => { preparedArrived = true; });
            let view: PrView;
            try { view = await api.openInboxPr(key, scope, generation); }
            finally { unsubscribe(); }
            if (generation !== localContextGeneration) return;
            const selected = store.selectedPath ?? previousPath;
            announceCheckedView(key, view);
            applyInboxView(key, view, selected);
          } catch (error) {
            if (generation === localContextGeneration) throw error;
          } finally {
            if (generation === localContextGeneration) store.openingPrNumber = null;
          }
        }));
        return;
      }
      await withBusy(() => guard(async () => {
        const generation = ++localContextGeneration;
        store.inboxPreview = null;
        store.openingPrNumber = null;
        const previous = { key: store.currentRepoId && store.view ? { repoId: store.currentRepoId, prNumber: store.view.pr.number } : null, view: store.view, path: store.selectedPath };
        const unsubscribe = watchInboxPreview(generation);
        try {
          const candidate = key ? { key, view: await api.openInboxPr(key, scope, generation) } : await api.openInboxCandidate(scope, after, generation);
          if (generation !== localContextGeneration) return;
          if (!candidate) {
            if (previous.key && previous.view) applyInboxView(previous.key, previous.view, previous.path);
            else {
              const showedPreview = store.inboxPreview !== null;
              store.leaveReview();
              if (showedPreview) store.error = "The displayed pull request no longer needs your review.";
            }
            return;
          }
          announceCheckedView(candidate.key, candidate.view);
          applyInboxView(candidate.key, candidate.view, store.selectedPath);
        } finally {
          unsubscribe();
          if (generation === localContextGeneration) store.openingPrNumber = null;
        }
      }));
    },
    async finishInbox(request) {
      if (store.openingPrNumber !== null || store.view?.serviceStateFresh === false || store.writingReview) return false;
      let finished = false;
      await withBusy(() => guard(async () => {
        const generation = ++localContextGeneration;
        const previous = store.view!;
        const path = store.selectedPath;
        store.openingPrNumber = request.key.prNumber;
        const unsubscribe = watchInboxPreview(generation);
        try {
          const result = await api.finishInbox(request, generation);
          if ((window as unknown as { ganderTraceFinish?: boolean }).ganderTraceFinish) console.log("FINISH_TRACE", JSON.stringify({ at: Date.now(), stage: "renderer.reply", key: `${request.key.repoId}#${request.key.prNumber}` }));
          finished = true;
          if (generation !== localContextGeneration) return;
          if (result.next) {
            announceCheckedView(result.next.key, result.next.view);
            applyInboxView(result.next.key, result.next.view, store.selectedPath);
          } else {
            if (store.inboxPreview && (store.currentRepoId !== request.key.repoId || store.view?.pr.number !== request.key.prNumber)) {
              store.error = "The next pull request could not be confirmed as ready. Your review was finished.";
            }
            applyInboxView(request.key, previous, path);
          }
          if (result.nextError) store.error = result.nextError;
        } catch (error) {
          // A refused write returns the reader only if they have not since navigated.
          if (generation === localContextGeneration) {
            localContextGeneration++;
            applyInboxView(request.key, previous, path);
            store.openingPrNumber = null;
            throw error;
          }
          store.error = `Could not finish ${request.key.repoId}#${request.key.prNumber}: ${readable((error as Error).message)}`;
        } finally {
          unsubscribe();
          if (generation === localContextGeneration) store.openingPrNumber = null;
        }
      }));
      return finished;
    },
    async reopenReview(expectedReviewVersion) {
      await guard(async () => { await writeReview((context) => api.reopenInbox({ repoId: context.repoId, prNumber: context.prNumber }, context.reviewSessionId!, expectedReviewVersion)); });
    },
    async openPr(prNumber: number) {
      await guard(async () => {
        const repoId = store.targetRepoId;
        if (!repoId) throw new Error("no repo selected");
        await applyOpenedPr(repoId, prNumber, ++localContextGeneration);
      });
    },
    async openLocal(path: string) {
      await userAction(() => withBusy(() => guard(async () => {
        const repoId = store.targetRepoId;
        if (!repoId) throw new Error("no repo selected");
        localFileRequest++;
        const generation = ++localContextGeneration;
        if (store.openingPrNumber !== null) store.selectedPrNumber = store.view?.pr.number ?? null;
        store.openingPrNumber = null;
        const localView = await api.openLocal(repoId, path);
        if (generation !== localContextGeneration) return;
        store.localView = localView;
        store.currentRepoId = repoId;
        store.targetWorktreePath = path;
        store.view = null;
        store.selectedPath = store.localView.files[0]?.path ?? null;
        const localFiles = await api.listLocalFiles(path, "");
        if (generation !== localContextGeneration) return;
        store.localFiles = localFiles;
        store.loadedLocalDirectories = [];
        store.localSurface = "explorer";
        store.selectedPath = firstLocalFilePath();
        const localFile = store.selectedPath ? await api.localFile(path, store.selectedPath) : null;
        if (generation !== localContextGeneration) return;
        store.localFile = localFile;
        store.lastFetchAt = new Date().toISOString();
      })));
    },
    async loadLocalDirectory(directory: string) {
      if (store.loadedLocalDirectories.includes(directory)) return;
      await userAction(() => withExplorerMutation(() => guard(async () => {
        if (!store.localView) throw new Error("no local worktree open");
        const worktreePath = store.localView.worktree.path;
        const generation = localContextGeneration;
        const entries = await api.listLocalFiles(worktreePath, directory);
        if (generation !== localContextGeneration || store.localView?.worktree.path !== worktreePath) return;
        store.localFiles = [
          ...store.localFiles.filter((entry) => parentDirectory(entry.path) !== directory),
          ...entries,
        ];
        store.loadedLocalDirectories.push(directory);
      })));
    },
    showLocalSurface(surface) {
      if (!store.localView) return;
      store.localSurface = surface;
      if (surface === "changes" && !store.localView.files.some((file) => file.path === store.selectedPath)) {
        store.selectedPath = store.localView.files[0]?.path ?? null;
      } else if (surface === "explorer" && !store.localFiles.some((file) => file.kind === "file" && file.path === store.selectedPath)) {
        store.selectedPath = firstLocalFilePath();
      }
      if (surface === "explorer" && store.selectedPath) void selectLocalFile(store.selectedPath);
    },
    async reloadReviewServer() {
      const repoId = store.currentRepoId;
      const prNumber = store.view?.pr.number;
      const generation = ++localContextGeneration;
      const targetRepoId = store.targetRepoId;
      clearPrSource(targetRepoId !== null);
      serviceStatusRequest++;
      store.openingPrNumber = null;
      store.view = null;
      store.inboxPreview = null;
      store.selectedPrNumber = null;
      if (!store.localView) store.selectedPath = null;
      await withBusy(() => guard(async () => {
        // Reopening a review and loading the repository list are independent. A failed
        // reopen must still leave the new source's list with its own result or error.
        const results = await Promise.allSettled([
          repoId && prNumber !== undefined ? applyOpenedPr(repoId, prNumber, generation) : Promise.resolve(),
          targetRepoId ? loadContexts(targetRepoId) : Promise.resolve(),
        ]);
        if (generation !== localContextGeneration) return;
        const errors = results
          .filter((result): result is PromiseRejectedResult => result.status === "rejected")
          .map((result) => (result.reason as Error).message);
        if (errors.length) throw new Error(errors.join("\n"));
      }));
    },
    async refresh(canApply = () => true) {
      await withBusy(() => guard(async () => {
        if (store.openingPrNumber !== null) return;
        if (store.localView) {
          const worktreePath = store.localView.worktree.path;
          const generation = localContextGeneration;
          // The poll can still be in flight when the reviewer opens something else, which
          // closes this worktree in the main process. Its refusal then means this request
          // was superseded, not that anything failed, so it must not reach the reviewer as
          // an error about a worktree they have already left.
          let refreshed;
          try {
            refreshed = await api.refreshLocal(worktreePath);
          } catch (err) {
            if (superseded(generation, worktreePath)) return;
            throw err;
          }
          if (superseded(generation, worktreePath)) return;
          applyLocalView(refreshed);
          await refreshExplorer();
        } else if (store.currentRepoId && store.view) {
          const previousError = store.error;
          const generation = checkoffGeneration;
          const view = await currentReview((context) => api.refreshPr(context.repoId, context.prNumber, context.reviewSessionId));
          if (!view || generation !== checkoffGeneration || !canApply()) return;
          store.view = view;
          if (view.serviceStateFresh !== false) store.inboxPreview = null;
          syncCurrentProgress();
          if (view.serviceStateFresh !== false && previousError !== null
            && store.error === previousError && isReviewConnectionError(previousError)) {
            store.error = null;
          }
          await store.checkService();
        } else return;
        store.lastFetchAt = new Date().toISOString();
      }));
    },
    async fetchNow() {
      await userAction(() => store.refresh());
    },
    async refreshPrs() {
      const repoId = store.targetRepoId;
      if (repoId === null) return;
      // Deliberately quiet: no busy flag and no error reset, because this also runs when the
      // window regains focus, where a spinner and a cleared error would arrive unasked for.
      await guard(() => loadContexts(repoId, inboxContexts));
    },
    async setChecked(path: string, checked: boolean) {
      await guard(async () => {
        const result = await writeReview((context) => api.setChecked(context.repoId, context.prNumber, path, checked, context.reviewSessionId, displayedFiles([path])));
        if (!result) return;
        checkoffGeneration++;
        store.view = result.view;
        if (result.checkoffError) store.error = result.checkoffError;
        else if (result.githubError !== null) store.error = result.githubError;
        syncCurrentProgress();
      });
    },
    async setCheckedMany(paths: string[], checked: boolean) {
      await guard(async () => {
        const result = await writeReview((context) => api.setCheckedMany(context.repoId, context.prNumber, paths, checked, context.reviewSessionId, displayedFiles(paths)));
        if (!result) return;
        checkoffGeneration++;
        store.view = result.view;
        if (result.checkoffError) store.error = result.checkoffError;
        else if (result.githubError !== null) store.error = result.githubError;
        syncCurrentProgress();
      });
    },
    async reviewedSnapshot(path: string) {
      if (!store.currentRepoId || !store.view) return null;
      const checkoff = store.view.files.find(file => file.path === path)?.checkoff;
      if (!checkoff) throw new Error("The saved snapshot does not match the displayed review. Refresh the review before comparing it.");
      const displayed = { ...checkoff };
      const snapshot = await currentReview((context) => api.reviewedSnapshot(context.repoId, context.prNumber, path, context.reviewSessionId, displayed));
      if (snapshot === undefined) throw new Error("The review changed while the saved snapshot was loading. Refresh the review before comparing it.");
      return snapshot;
    },
    async imagePreview(path: string) {
      if (store.localView) return api.localImagePreview(path);
      if (!store.currentRepoId || !store.view) return null;
      const file = store.view.files.find(file => file.path === path);
      if (!file) return null;
      const displayed = { baseHash: file.baseHash, headHash: file.headHash };
      const preview = await currentReview((context) => api.imagePreview(context.repoId, context.prNumber, path, context.reviewSessionId, displayed));
      if (preview === undefined) throw new Error("The review changed while the image was loading. Refresh the review before comparing it.");
      return preview;
    },
    async captureNoteDraft(target) {
      let id: string | null = null;
      await guard(async () => {
        const headSha = store.view?.reviewHeadSha;
        if (!headSha) return;
        await writeReview(async (context) => {
          id = await api.captureNoteDraft(context.repoId, context.prNumber, target, headSha, context.reviewSessionId);
        });
      });
      return id;
    },
    async saveNoteDraft(id, text) {
      let saved = false;
      await guard(async () => {
        const view = await writeReview(async (context) => {
          const result = await api.saveNoteDraft(id, text, context.reviewSessionId);
          // An acknowledged save still belongs to the original draft after navigation.
          saved = true;
          return result;
        });
        if (view) store.view = view;
      });
      return saved;
    },
    async deleteNote(id: number) {
      await guard(async () => {
        const view = await writeReview((context) => api.deleteNote(context.repoId, context.prNumber, id, context.reviewSessionId));
        if (view) store.view = view;
      });
    },
    async updateNote(id, input) {
      await guard(async () => {
        const view = await writeReview((context) => api.updateNote(context.repoId, context.prNumber, id, input, context.reviewSessionId));
        if (view) store.view = view;
      });
    },
    select(path: string) {
      store.selectedPath = path;
      if (store.localView && store.localSurface === "explorer") void selectLocalFile(path);
    },
    files() {
      return store.localView?.files ?? store.view?.files ?? [];
    },
    isLocal() {
      return store.localView !== null;
    },
    progress() {
      const files = store.view?.files ?? [];
      return { done: files.filter((f) => f.checked).length, total: files.length };
    },
  });

  api.onLocalViewChanged((update) => {
    if (store.localView?.worktree.path !== update.path) return;
    if (update.view === null) {
      store.error = update.error;
      return;
    }
    applyLocalView(update.view);
    void refreshExplorer().catch((err: Error) => { store.error = err.message; });
    store.lastFetchAt = new Date().toISOString();
  });

  function applyLocalView(view: LocalView): void {
    store.localView = view;
    if (store.localSurface === "changes" && !view.files.some((file) => file.path === store.selectedPath)) {
      store.selectedPath = view.files[0]?.path ?? null;
    }
  }

  async function selectLocalFile(path: string): Promise<void> {
    if (!store.localView) return;
    const request = ++localFileRequest;
    const worktreePath = store.localView.worktree.path;
    store.localFile = null;
    try {
      const file = await api.localFile(worktreePath, path);
      if (request === localFileRequest && store.localView?.worktree.path === worktreePath && store.selectedPath === path) {
        store.localFile = file;
      }
    } catch (err) {
      if (request !== localFileRequest) return;
      store.error = (err as Error).message;
      store.localFile = null;
    }
  }

  /** True once the reviewer has moved on from the worktree a request was made for. */
  function superseded(generation: number, worktreePath: string): boolean {
    return generation !== localContextGeneration || store.localView?.worktree.path !== worktreePath;
  }

  async function refreshExplorer(): Promise<void> {
    await withExplorerMutation(refreshExplorerNow);
  }

  async function refreshExplorerNow(): Promise<void> {
    if (!store.localView) return;
    const worktreePath = store.localView.worktree.path;
    const generation = localContextGeneration;
    const files = await api.listLocalFiles(worktreePath, "");
    const stillExpanded: string[] = [];
    for (const directory of [...store.loadedLocalDirectories].sort((left, right) => left.split("/").length - right.split("/").length)) {
      if (!files.some((entry) => entry.kind === "directory" && entry.path === directory)) continue;
      files.push(...await api.listLocalFiles(worktreePath, directory));
      stillExpanded.push(directory);
    }
    if (generation !== localContextGeneration || store.localView?.worktree.path !== worktreePath) return;
    store.localFiles = files;
    store.loadedLocalDirectories = stillExpanded;
    if (store.localSurface !== "explorer") return;
    if (!store.localFiles.some((file) => file.kind === "file" && file.path === store.selectedPath)) {
      store.selectedPath = firstLocalFilePath();
    }
    if (store.selectedPath) await selectLocalFile(store.selectedPath);
    else store.localFile = null;
  }

  async function withExplorerMutation(fn: () => Promise<void>): Promise<void> {
    const operation = explorerMutation.then(fn, fn);
    explorerMutation = operation.catch(() => {});
    await operation;
  }

  function firstLocalFilePath(): string | null {
    return store.localFiles.find((entry) => entry.kind === "file")?.path ?? null;
  }

  function clearPrSource(loading: boolean): void {
    targetContextRequest++;
    contextsRepo = null;
    inboxContexts = false;
    store.prsSourceGeneration++;
    store.prs = [];
    store.prsLoading = loading;
    store.prsError = null;
  }

  async function loadContexts(repoId: string, fromInbox = false): Promise<void> {
    if (store.targetRepoId !== repoId) return;
    const request = ++targetContextRequest;
    contextsRepo = repoId;
    inboxContexts = fromInbox;
    store.prsLoading = true;
    // The inbox already owns the open-PR listing. Only discover local worktrees here;
    // running the old progress loader would download history and recompute every diff.
    const prRead = fromInbox ? api.inboxSnapshot().then(snapshot => snapshot.rows.filter(row => row.repoId === repoId && row.reason !== "Merged" && row.reason !== "Closed").map(row => ({ ...row.pr, reviewProgress: null }))) : api.listPrs(repoId);
    const [prs, worktrees] = await Promise.allSettled([prRead, api.listWorktrees(repoId)]);
    if (request !== targetContextRequest || store.targetRepoId !== repoId) return;
    store.prsLoading = false;
    if (prs.status === "fulfilled") store.prs = prs.value;
    store.prsError = prs.status === "rejected" ? readable((prs.reason as Error).message) : null;
    store.worktrees = worktrees.status === "fulfilled" ? worktrees.value : [];
    const errors = [prs, worktrees]
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map((result) => (result.reason as Error).message);
    if (errors.length) throw new Error(errors.join("\n"));
  }

  function preferredWorktreePath(repoId: string): string | null {
    const registered = store.repos.find((repo) => repo.repoId === repoId)?.localPath;
    return store.worktrees.find((worktree) => worktree.path === store.targetWorktreePath)?.path
      ?? store.worktrees.find((worktree) => worktree.path === registered)?.path
      ?? store.worktrees[0]?.path
      ?? null;
  }

  function requireOpenPr(): { repoId: string; prNumber: number; reviewSessionId?: string } {
    if (!store.currentRepoId || !store.view) throw new Error("no PR open");
    return { repoId: store.currentRepoId, prNumber: store.view.pr.number, reviewSessionId: store.view.reviewSessionId };
  }

  async function currentReview<T>(action: (context: ReturnType<typeof requireOpenPr>) => Promise<T>): Promise<T | undefined> {
    const generation = localContextGeneration;
    const context = requireOpenPr();
    try {
      const result = await action(context);
      if (generation !== localContextGeneration || context.reviewSessionId !== store.view?.reviewSessionId) return undefined;
      return result;
    } catch (error) {
      if (generation !== localContextGeneration) return undefined;
      throw error;
    }
  }

  function displayedFiles(paths: string[]) {
    // Vue's reactive proxies cannot cross Electron's structured-clone boundary.
    return store.view?.files.filter(file => paths.includes(file.path))
      .map(file => ({ ...file, checkoff: file.checkoff ? { ...file.checkoff } : null }));
  }

  function writeReview<T>(action: (context: ReturnType<typeof requireOpenPr>) => Promise<T>): Promise<T | undefined> {
    if (store.view?.diffOutdated && store.view.closedAs && store.view.serviceStateFresh === false) throw new Error(OUTDATED_TERMINAL_DIFF);
    if (store.view?.serviceStateFresh === false) throw new Error(STALE_SERVICE_DATA_WRITE_ERROR);
    if (store.openingPrNumber !== null) {
      throw new Error(`Wait for the pull request to finish opening. ${UNSAVED_CHANGE}`);
    }
    reviewWrites.value++;
    return currentReview(action).finally(() => { reviewWrites.value--; });
  }

  function watchInboxPreview(generation: number, received?: () => void): () => void {
    return api.onInboxPreview((id, preview: InboxPreview) => {
      if (id !== generation || generation !== localContextGeneration) return;
      received?.();
      const { key, view } = preview;
      const same = store.currentRepoId === key.repoId && store.view?.pr.number === key.prNumber;
      const path = (same ? store.selectedPath : null) ?? lastPath(key);
      if (store.targetRepoId !== key.repoId) {
        clearPrSource(true);
        store.worktrees = [];
        store.targetWorktreePath = null;
      }
      if (store.inboxPreview && (store.inboxPreview.key.repoId !== key.repoId || store.inboxPreview.key.prNumber !== key.prNumber)) store.error = "The previous pull request could not be confirmed as ready. Checking the next one.";
      inboxContexts = true;
      store.inboxPreview = { key, pr: view.pr };
      store.currentRepoId = store.targetRepoId = key.repoId;
      store.selectedPrNumber = store.openingPrNumber = key.prNumber;
      store.localView = null;
      store.view = { ...view, serviceStateFresh: false };
      store.selectedPath = landOn(view.files, path);
      void guard(() => store.checkService());
    });
  }

  function announceCheckedView(key: InboxKey, view: PrView): void {
    const preview = store.view;
    if (!preview || !store.inboxPreview) return;
    if (store.currentRepoId !== key.repoId || preview.pr.number !== key.prNumber) {
      store.error = "The previous pull request could not be confirmed as ready. Showing the next one.";
      return;
    }
    if (view.closedAs) return;
    if ((preview.reviewHeadSha ?? preview.pr.headSha) !== (view.reviewHeadSha ?? view.pr.headSha) || preview.pr.baseRef !== view.pr.baseRef ||
      preview.files.length !== view.files.length || preview.files.some(file => !view.files.some(current => current.path === file.path && current.baseHash === file.baseHash && current.headHash === file.headHash))) {
      store.error = "This pull request changed while checking it. Showing the current diff.";
    }
  }

  function applyInboxView(selected: InboxKey, view: PrView, previousPath?: string | null): void {
    const changedProject = store.targetRepoId !== selected.repoId;
    const needsContexts = changedProject || contextsRepo !== selected.repoId || store.prsError !== null;
    store.inboxPreview = null;
    store.targetRepoId = selected.repoId;
    store.currentRepoId = selected.repoId;
    store.selectedPrNumber = selected.prNumber;
    store.view = view;
    store.localView = null;
    store.selectedPath = landOn(view.files, previousPath);
    store.lastFetchAt = new Date().toISOString();
    if (changedProject) {
      clearPrSource(true);
      store.worktrees = [];
      store.targetWorktreePath = null;
    }
    void guard(() => store.checkService());
    if (needsContexts) void guard(async () => {
      await loadContexts(selected.repoId, true);
      if (store.targetRepoId === selected.repoId) store.targetWorktreePath = preferredWorktreePath(selected.repoId);
    });
  }

  /** Makes a repository the target and loads its pull requests and worktrees. */
  async function activateRepo(repoId: string): Promise<void> {
    await prepareTargetRepo(repoId);
    try {
      await loadContexts(repoId);
    } finally {
      // A GitHub failure must not make a usable local checkout disappear, but a slow
      // superseded load must not rewrite the target chosen after it either.
      if (store.targetRepoId === repoId) store.targetWorktreePath = preferredWorktreePath(repoId);
    }
  }

  /** Opens a pull request and lands the view on it, unless a later open superseded this one. */
  async function applyOpenedPr(repoId: string, prNumber: number, generation: number): Promise<void> {
    store.inboxPreview = null;
    store.selectedPrNumber = prNumber;
    store.openingPrNumber = prNumber;
    let freshArrived = false;

    function show(view: PrView): void {
      const previousPath = store.currentRepoId === repoId && store.view?.pr.number === prNumber
        ? store.selectedPath : null;
      store.view = view;
      store.currentRepoId = repoId;
      store.localView = null;
      store.selectedPath = view.files.find((file) => file.path === previousPath)?.path ?? view.files[0]?.path ?? null;
    }

    // The main process owns the cache and ties it to the current service connection.
    // A cached view is readable immediately. Writes wait for the authoritative open.
    const cached = api.cachedPr(repoId, prNumber);
    void cached.then((view) => {
      if (view && generation === localContextGeneration && !freshArrived) show(view);
    }, () => { /* The authoritative open reports errors. */ });

    try {
      const view = await api.openPr(repoId, prNumber);
      if (generation !== localContextGeneration) return;
      freshArrived = true;
      show(view);
      syncCurrentProgress();
      if (view.serviceStateFresh !== false) store.lastFetchAt = new Date().toISOString();
      store.openingPrNumber = null;
      await store.checkService();
    } catch (error) {
      if (generation !== localContextGeneration) return;
      freshArrived = true;
      store.selectedPrNumber = store.view?.pr.number ?? null;
      throw error;
    } finally {
      if (generation === localContextGeneration) store.openingPrNumber = null;
    }
  }

  async function prepareTargetRepo(repoId: string): Promise<void> {
    if (store.targetRepoId === repoId) return;
    if (store.currentRepoId !== null || store.view !== null || store.localView !== null) await clearLoadedView();
    clearPrSource(true);
    store.worktrees = [];
    store.targetRepoId = repoId;
    store.targetWorktreePath = null;
    store.selectedPrNumber = null;
  }

  async function clearLoadedView(): Promise<void> {
    localContextGeneration++;
    store.inboxPreview = null;
    store.openingPrNumber = null;
    localFileRequest++;
    await api.closeLocal();
    store.currentRepoId = null;
    store.view = null;
    store.localView = null;
    store.localFiles = [];
    store.loadedLocalDirectories = [];
    store.localFile = null;
    store.selectedPath = null;
  }

  // An error stays on screen until the reviewer dismisses it or starts something new.
  // Clearing it on any success meant the 30-second poll wiped failures before they
  // could be read — the app looked fine while nothing had actually worked.
  async function guard(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      store.error = readable((err as Error).message);
      // Failed service writes already surface above; update the persistent status too.
      // This is only a health read, never a retry of the authored-state mutation.
      await store.checkService();
    }
  }

  // Wraps the actions the reviewer starts themselves. Those do clear the previous
  // error: they are the reviewer saying "try again".
  async function userAction(fn: () => Promise<void>): Promise<void> {
    store.error = null;
    await fn();
  }

  async function withBusy(fn: () => Promise<void>): Promise<void> {
    busyActions.value++;
    try {
      await fn();
    } finally {
      busyActions.value--;
    }
  }

  api.onGithubViewedSyncStatus(applyGithubViewedSync);
  return store;
}
