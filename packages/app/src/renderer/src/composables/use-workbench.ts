import { computed, onBeforeUnmount, onMounted, shallowRef, type ComputedRef, type ShallowRef } from "vue";
import type { OpenTarget } from "@gander/shared";
import type { GanderApi } from "../api.js";
import type { Store } from "../store.js";

/** The four things the activity rail can put on screen. */
export type WorkbenchMode = "explorer" | "changes" | "pulls" | "settings";
export type SettingsCategory = "workbench" | "editor" | "connection";

type LocalMode = "explorer" | "changes";

export interface Workbench {
  activeMode: ShallowRef<WorkbenchMode>;
  /**
   * Settings covers the work surface instead of replacing it: rebuilding the editor every
   * time the reviewer checks a setting is the cost this avoids.
   */
  surfaceMode: ComputedRef<Exclude<WorkbenchMode, "settings">>;
  settingsCategory: ShallowRef<SettingsCategory>;
  /** No review service is configured, so pull requests are out of reach until one is. */
  unconfigured: ShallowRef<boolean>;
  openSettings(category?: SettingsCategory): void;
  closeSettings(): void;
  onConnected(): Promise<void>;
  openExternalTarget(target: OpenTarget): Promise<void>;
  chooseRepo(repoId?: string): Promise<void>;
  removeRepo(repoId: string): Promise<void>;
  selectRepo(repoId: string): Promise<void>;
  selectWorktree(path: string): Promise<void>;
  selectMode(mode: WorkbenchMode): Promise<void>;
  openPr(prNumber: number): Promise<void>;
}

/**
 * Which surface the window is showing, and everything that changes it.
 *
 * The rule underneath all of it: opening a target decides where the reviewer lands, and
 * the reviewer's own navigation always wins over a load that is still in flight.
 */
export function useWorkbench(store: Store, api: GanderApi): Workbench {
  const activeMode = shallowRef<WorkbenchMode>("pulls");
  const modeBeforeSettings = shallowRef<Exclude<WorkbenchMode, "settings">>("pulls");
  const settingsCategory = shallowRef<SettingsCategory>("workbench");
  const unconfigured = shallowRef(false);
  let modeGeneration = 0;

  const surfaceMode = computed(() => (
    activeMode.value === "settings" ? modeBeforeSettings.value : activeMode.value
  ));

  async function refreshConnectionState(): Promise<void> {
    const connection = await api.getServers();
    unconfigured.value = connection.servers.length === 0 && !connection.fromEnvironment;
    await store.checkService();
  }

  function openSettings(category: SettingsCategory = "workbench"): void {
    modeGeneration++;
    if (activeMode.value !== "settings") modeBeforeSettings.value = activeMode.value;
    settingsCategory.value = category;
    activeMode.value = "settings";
  }

  function closeSettings(): void {
    activeMode.value = modeBeforeSettings.value;
    void refreshConnectionState();
  }

  async function onConnected(): Promise<void> {
    await refreshConnectionState();
    await store.loadRepos();
  }

  async function openLocalTarget(
    path: string,
    mode: LocalMode,
    contextError: string | null,
  ): Promise<void> {
    await store.openLocal(path);
    const localError = store.error;
    const errors = [...new Set([contextError, localError].filter((error): error is string => error !== null))];
    store.error = errors.length ? errors.join("\n") : null;
    if (localError) return;
    store.showLocalSurface(mode);
    activeMode.value = mode;
  }

  async function openExternalTarget(target: OpenTarget): Promise<void> {
    const generation = ++modeGeneration;
    if (target.prNumber !== null) activeMode.value = "pulls";
    await store.openTarget(target);
    if (generation !== modeGeneration) return;
    if (target.prNumber === null && store.targetRepoId === target.repoId) {
      activeMode.value = "pulls";
      await store.openInbox(undefined, target.repoId);
      return;
    }
    // A named pull request opens in the review even for a repository with no checkout on
    // this machine: the command named a review, not a folder.
    if (target.prNumber !== null && store.targetRepoId === target.repoId) {
      activeMode.value = "pulls";
      return;
    }
    if (store.targetRepoId !== target.repoId || store.targetWorktreePath === null) {
      activeMode.value = "explorer";
      return;
    }
    if (store.targetWorktreePath) {
      await openLocalTarget(store.targetWorktreePath, "explorer", store.error);
    } else activeMode.value = "pulls";
  }

  async function selectRepo(repoId: string): Promise<void> {
    modeGeneration++;
    await store.selectRepo(repoId);
    const contextError = store.error;
    if (!store.targetWorktreePath) {
      activeMode.value = "explorer";
      return;
    }
    await openLocalTarget(store.targetWorktreePath, "explorer", contextError);
  }

  /** Register a repository from a folder on disk, and open its checkout. `repoId` names the one the reviewer is being asked to locate. */
  async function chooseRepo(repoId?: string): Promise<void> {
    modeGeneration++;
    if (!await store.chooseLocalRepo(repoId)) return;
    const contextError = store.error;
    if (!store.targetWorktreePath) {
      activeMode.value = "explorer";
      return;
    }
    await openLocalTarget(store.targetWorktreePath, "explorer", contextError);
  }

  async function removeRepo(repoId: string): Promise<void> {
    modeGeneration++;
    await store.removeRepo(repoId);
    activeMode.value = "explorer";
    const next = store.repos[0];
    if (next) await selectRepo(next.repoId);
  }

  async function selectWorktree(path: string): Promise<void> {
    modeGeneration++;
    const nextMode = activeMode.value === "changes" ? "changes" : "explorer";
    await store.openLocal(path);
    if (store.error) return;
    store.showLocalSurface(nextMode);
    activeMode.value = nextMode;
  }

  async function selectMode(mode: WorkbenchMode): Promise<void> {
    modeGeneration++;
    if (mode === "settings") {
      openSettings();
      return;
    }
    if (mode === "pulls") {
      activeMode.value = "pulls";
      if (store.selectedPrNumber !== null && (store.view?.pr.number !== store.selectedPrNumber || store.currentRepoId !== store.targetRepoId)) {
        await store.openPr(store.selectedPrNumber);
      }
      return;
    }

    activeMode.value = mode;
    if (!store.targetWorktreePath && store.targetRepoId) await store.selectRepo(store.targetRepoId);
    const path = store.targetWorktreePath;
    if (!path) return;
    if (store.localView?.worktree.path !== path || store.currentRepoId !== store.targetRepoId) await store.openLocal(path);
    if (!store.error) store.showLocalSurface(mode);
  }

  async function openPr(prNumber: number): Promise<void> {
    modeGeneration++;
    activeMode.value = "pulls";
    await store.openPr(prNumber);
  }

  /** What the window opens with: the target named on the command line, or the last repository. */
  async function start(): Promise<void> {
    void refreshConnectionState();
    await store.loadRepos();

    const target = await api.initialTarget();
    if (target !== null) {
      await openExternalTarget(target);
      return;
    }

    const firstRepo = store.repos[0];
    // Loading the initial repository must not switch away from Pull Requests or from
    // a view the reviewer selected while startup was still in flight.
    if (firstRepo) {
      await store.openInbox();
      if (!store.view && store.targetRepoId === null) await store.selectRepo(firstRepo.repoId);
    }
  }

  // The main process can name a target at any time — at launch, and again whenever
  // `bin/gander` is run against this window.
  let unsubscribeOpenTarget: (() => void) | null = null;
  let unsubscribeOpenSettings: (() => void) | null = null;
  let unsubscribeServers: (() => void) | null = null;

  onMounted(async () => {
    unsubscribeServers = api.onServersChanged(() => { void store.reloadReviewServer(); });
    unsubscribeOpenTarget = api.onOpenTarget((target) => { void openExternalTarget(target); });
    unsubscribeOpenSettings = api.onOpenSettings(() => openSettings());
    await start();
  });

  onBeforeUnmount(() => {
    unsubscribeOpenTarget?.();
    unsubscribeOpenSettings?.();
    unsubscribeServers?.();
  });

  return {
    activeMode,
    surfaceMode,
    settingsCategory,
    unconfigured,
    openSettings,
    closeSettings,
    onConnected,
    openExternalTarget,
    chooseRepo,
    removeRepo,
    selectRepo,
    selectWorktree,
    selectMode,
    openPr,
  };
}
