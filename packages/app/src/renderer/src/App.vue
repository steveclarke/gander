<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowReactive, shallowRef, watch } from "vue";
import { X } from "@lucide/vue";
import type { InboxKey, InboxRow, InboxSnapshot } from "../../inbox.js";
import ReviewFooter from "./components/ReviewFooter.vue";
import ReviewInbox from "./components/ReviewInbox.vue";
import { api } from "./api.js";
import { createStore, readable } from "./store.js";
import { createEditorSettingsStore } from "./editor-settings-store.js";
import { effectiveTreeTypography } from "../../settings.js";
import { basename } from "./paths.js";
import { currentLine } from "./selection.js";
import type { NoteDraft, NoteTarget } from "./selection.js";
import { useWorkbench } from "./composables/use-workbench.js";
import { useReviewKeyboard } from "./composables/use-review-keyboard.js";
import { useWindowZoom } from "./composables/use-window-zoom.js";
import { useBackgroundRefresh } from "./composables/use-background-refresh.js";
import ActivityRail from "./components/ActivityRail.vue";
import ConfirmDialog from "./components/ConfirmDialog.vue";
import ServerChoiceDialog from "./components/ServerChoiceDialog.vue";
import KeymapHelp from "./components/KeymapHelp.vue";
import LocalSurface from "./components/LocalSurface.vue";
import ReviewSurface from "./components/ReviewSurface.vue";
import SettingsPane from "./components/SettingsPane.vue";
import StatusBar from "./components/StatusBar.vue";
import TargetBar from "./components/TargetBar.vue";
import WorkbenchSidebar from "./components/WorkbenchSidebar.vue";
import QuickFilePicker from "./components/QuickFilePicker.vue";
import { revealReviewFile } from "./tree-nav.js";

const store = createStore(api);
const editorSettings = createEditorSettingsStore(api, api.initialWindowState.colorTheme);
const {
  activeMode, surfaceMode, settingsCategory, unconfigured,
  openSettings, closeSettings, onConnected,
  chooseRepo, removeRepo, selectRepo, selectWorktree, selectMode, openPr,
} = useWorkbench(store, api);
const { level: zoomLevel, change: changeZoom } = useWindowZoom(api);
const integratedTitleBar = api.initialWindowState.windowStyle === "integrated-titlebar";

const drafts = shallowReactive(new Map<string, NoteDraft>());
const capturingDrafts = new Set<string>();
const reviewKey = computed(() => {
  if (!store.view?.reviewServerKey || !store.currentRepoId || store.currentRepoId !== store.targetRepoId) return null;
  return JSON.stringify([store.view.reviewServerKey, store.currentRepoId, store.view.pr.number]);
});
const noteDraft = computed(() => reviewKey.value === null ? null : drafts.get(reviewKey.value) ?? null);
const noteFocusRequest = shallowRef(0);
const drawerOpen = ref(false);
const treeVisible = ref(true);
const helpOpen = ref(false);
const quickFileOpen = shallowRef(false);
const repoPendingRemoval = ref<string | null>(null);
const reviewSurface = ref<InstanceType<typeof ReviewSurface> | null>(null);

const inbox = shallowRef<InboxSnapshot | null>(null);
const scope = ref<string | null>(null);
const expanded = ref(false);
const projectPicker = ref<InstanceType<typeof TargetBar> | null>(null);
const selectedInboxKey = computed<InboxKey | null>(() => store.inboxPreview?.key ?? (store.currentRepoId && store.view ? { repoId: store.currentRepoId, prNumber: store.view.pr.number } : null));
function applyInbox(snapshot: InboxSnapshot): void {
  if (inbox.value && snapshot.sequence < inbox.value.sequence) return;
  const previous = inbox.value?.rows.find(row => row.repoId === store.currentRepoId && row.prNumber === store.view?.pr.number);
  const current = snapshot.rows.find(row => row.repoId === store.currentRepoId && row.prNumber === store.view?.pr.number);
  inbox.value = snapshot;
  if (previous?.service.error && current?.service.observedAt && !current.service.error && store.view) {
    void store.checkService();
    void refreshReview();
  }
}
async function refreshInbox(): Promise<void> {
  try { applyInbox(await api.refreshInbox()); }
  catch (error) { store.error = readable((error as Error).message); }
}
async function selectScope(repoId: string | null): Promise<void> {
  scope.value = repoId;
  if (!store.view) await store.openInbox(undefined, repoId ?? undefined);
}
async function selectInbox(row: InboxRow): Promise<void> {
  const key = { repoId: row.repoId, prNumber: row.prNumber };
  expanded.value = false;
  await store.openInbox(key, scope.value ?? undefined, undefined, row.pr);
}
const selectedRow = computed(() => inbox.value?.rows.find(row => row.repoId === selectedInboxKey.value?.repoId && row.prNumber === selectedInboxKey.value.prNumber));
const readyNext = computed(() => inbox.value?.rows.some(row => row.needsYou && (!scope.value || row.repoId === scope.value) && row !== selectedRow.value));
const completed = ref<{ key: string; headSha: string; baseSha: string; handoffRevision: number } | null>(null);
const finishedCurrent = computed(() => {
  const view = store.view;
  const marker = completed.value;
  return !!view && !!marker && marker.key === reviewKey.value &&
    marker.headSha === (view.reviewHeadSha ?? view.pr.headSha) && marker.baseSha === view.pr.baseSha &&
    marker.handoffRevision === (selectedRow.value?.review?.handoffState.revision ?? 0) &&
    view.files.every(file => file.checked) && !view.notes.some(note => note.state === "addressed");
});
watch([reviewKey, finishedCurrent], ([key, finished]) => {
  if (!finished && key && completed.value?.key === key) completed.value = null;
});
type CompletionAction = "finish" | "next" | "notes" | "none";
const completion = computed<{ label: string; detail: string; action: CompletionAction }>(() => {
  const view = store.view;
  const next = !!readyNext.value;
  const label = view?.closedAs || finishedCurrent.value
    ? finishedCurrent.value && !next ? "Review finished" : "Next review"
    : next ? "Finish & next" : "Finish review";
  const blocked = (detail: string) => ({ label, detail, action: "none" as const });
  if (!view || !view.reviewSessionId || !selectedInboxKey.value) return blocked("");
  if (store.openingPrNumber !== null) return blocked("Opening pull request…");
  if (store.busy || store.writingReview) return blocked("Working…");
  // A terminal review has no writable state. Advancing never requires its old draft or
  // addressed notes to be resolved, and a completed review needs no second Finish.
  if (view.closedAs || finishedCurrent.value) {
    return next ? { label, detail: "", action: "next" } : blocked(finishedCurrent.value ? "Review finished" : "No reviews need you");
  }
  if (store.serviceStatus.state === "unreachable" || store.serviceStatus.state === "incompatible" ||
      view.serviceStateFresh === false || view.diffOutdated || selectedRow.value?.github.error || selectedRow.value?.content.error) {
    return blocked("Refresh the review");
  }
  if (noteDraft.value) return blocked("Save or dismiss the note first");
  if (view.notes.some(note => note.state === "addressed")) return { label: "Confirm answered notes", detail: "", action: "notes" };
  if (view.files.some(file => !file.checked)) return blocked("Review remaining files");
  return { label, detail: "", action: "finish" };
});
async function finishReview(): Promise<void> {
  const action = completion.value.action;
  const key = selectedInboxKey.value;
  if (action === "none" || !store.view || !key) return;
  if (action === "notes") { drawerOpen.value = true; return; }
  expanded.value = false;
  const current = reviewKey.value;
  if (action === "next") { await store.openInbox(undefined, scope.value ?? undefined, key); return; }
  const view = store.view;
  const version = selectedRow.value?.review?.reviewVersion ?? 0;
  const request = { key, reviewSessionId: view.reviewSessionId!, headSha: view.reviewHeadSha ?? view.pr.headSha, baseSha: view.pr.baseSha,
    reviewVersion: version, handoffRevision: selectedRow.value?.review?.handoffState.revision ?? 0, notes: JSON.parse(JSON.stringify(view.notes)), scope: scope.value ?? undefined, files: JSON.parse(JSON.stringify(view.files)) };
  if (await store.finishInbox(request)) {
    if (current) completed.value = { key: current, headSha: request.headSha, baseSha: request.baseSha, handoffRevision: request.handoffRevision };
  } else if (reviewKey.value === current) {
    await store.refresh();
    void refreshInbox();
  }
}
let inboxPoll: ReturnType<typeof setInterval> | undefined;
let listPoll: ReturnType<typeof setInterval> | undefined;
let unsubscribeSource: (() => void) | undefined;
let unsubscribeScope: (() => void) | undefined;
let unsubscribeInbox: (() => void) | undefined;
onMounted(() => {
  unsubscribeInbox = api.onInboxChanged(applyInbox);
  unsubscribeSource = api.onServersChanged(() => { inbox.value = null; void refreshInbox(); });
  unsubscribeScope = api.onOpenTarget(target => { scope.value = target.repoId; });
  void api.initialTarget().then(target => { if (target) scope.value = target.repoId; });
  listPoll = setInterval(() => void refreshInbox(), 120_000);
  inboxPoll = setInterval(() => void api.refreshInbox("service").then(applyInbox).catch(error => { store.error = readable((error as Error).message); }), 30_000);
  window.addEventListener("focus", refreshInbox);
  void api.inboxSnapshot().then(applyInbox).catch(error => { store.error = readable((error as Error).message); });
  void refreshInbox();
});
onBeforeUnmount(() => { unsubscribeInbox?.(); unsubscribeSource?.(); unsubscribeScope?.(); clearInterval(inboxPoll); clearInterval(listPoll); window.removeEventListener("focus", refreshInbox); });

const treeTypography = computed(() => effectiveTreeTypography(editorSettings.settings));
const repoName = computed(() => store.currentRepoId === null ? "" : basename(store.currentRepoId));

const treeJump = useReviewKeyboard({
  store,
  mode: () => activeMode.value,
  treeVisible,
  drawerOpen,
  helpOpen,
  diff: () => reviewSurface.value,
  captureNote: () => openNote(),
  openQuickFile,
  toggleInbox: () => { if (activeMode.value === "pulls") expanded.value = !expanded.value; },
  projectPicker: () => projectPicker.value?.toggle(),
  finishReview,
  dismissPanel: () => { if (drawerOpen.value) { drawerOpen.value = false; return true; } if (expanded.value) { expanded.value = false; return true; } return false; },
  showInbox: () => { if (activeMode.value === "pulls") expanded.value = true; },
});

const refreshReview = useBackgroundRefresh(store, () => store.view !== null || store.localView !== null);

onMounted(() => {
  void editorSettings.load();
  void store.loadGithubViewedSync();
});

// The notes belong to the pull request being reviewed, so leaving it puts them away.
watch(() => store.serviceStatus, (status, previous) => {
  if ((status.state === "connected" || status.state === "newer") && (previous.state === "unreachable" || previous.state === "incompatible")) void refreshInbox();
});

watch(activeMode, (mode) => {
  if (mode === "pulls") return;
  drawerOpen.value = false;
  quickFileOpen.value = false;
});

watch(reviewKey, async () => {
  quickFileOpen.value = false;
  await nextTick();
  document.querySelector(".right-files .tnode.sel")?.scrollIntoView({ block: "nearest" });
});
watch([noteDraft, activeMode], ([draft, mode]) => {
  if (draft && mode === "pulls") drawerOpen.value = true;
});

/** Opens the note editor. Without a target, the note lands on wherever the reviewer is. */
async function openNote(target?: NoteTarget): Promise<void> {
  const key = reviewKey.value;
  if (!key || !store.view || activeMode.value !== "pulls" || store.openingPrNumber !== null
    || store.view.serviceStateFresh === false || store.view.diffOutdated) return;
  drawerOpen.value = true;
  noteFocusRequest.value += 1;
  if (noteDraft.value || capturingDrafts.has(key)) return;
  const anchor = target ?? { path: store.selectedPath, line: store.selectedPath === null ? null : currentLine.value };
  capturingDrafts.add(key);
  const id = await store.captureNoteDraft(anchor).finally(() => capturingDrafts.delete(key));
  if (!id) return;

  const draft = reactive<NoteDraft>({
    reviewKey: key,
    target: anchor,
    text: "",
    saving: false,
    async save() {
      // Capture the store's live review before awaiting the write. A late save
      // completion can only remove the draft that sent it.
      const text = draft.text.trim();
      if (!text || draft.saving || draft !== noteDraft.value) return;
      draft.saving = true;
      try {
        if (await store.saveNoteDraft(id, text) && drafts.get(key) === draft) drafts.delete(key);
      } finally {
        draft.saving = false;
      }
    },
    discard() {
      if (drafts.get(key) === draft) drafts.delete(key);
      void api.discardNoteDraft(id);
    },
  });
  drafts.set(key, draft);
}

function openQuickFile(): void {
  if (!store.view || activeMode.value !== "pulls") return;
  helpOpen.value = false;
  quickFileOpen.value = true;
}

function selectQuickFile(path: string): void {
  revealReviewFile(path);
  store.select(path);
  quickFileOpen.value = false;
}

// A change reaches the review through serversChanged, which reopens it on the new server.
async function changeServer(repoId: string): Promise<void> {
  try { await api.changeRepoServer(repoId); }
  catch (err) { store.error = readable((err as Error).message); }
}

async function confirmRemoveRepo(): Promise<void> {
  const repoId = repoPendingRemoval.value;
  repoPendingRemoval.value = null;
  if (repoId !== null) await removeRepo(repoId);
}
</script>

<template>
  <div class="app">
    <div class="top-stack">
      <TargetBar
        ref="projectPicker"
        :inbox-mode="surfaceMode === 'pulls'"
        :expanded="expanded"
        :scope="scope"
        @select-scope="selectScope"
        @toggle-inbox="expanded = !expanded"
        @select-mode="selectMode"
        @leave-review="store.leaveReview(); expanded = true"
        :store="store"
        :integrated-title-bar="integratedTitleBar"
        @select-repo="selectRepo($event)"
        @select-worktree="selectWorktree"
        @select-pr="openPr"
        @open-folder="chooseRepo()"
        @locate-repo="chooseRepo($event)"
        @remove-repo="repoPendingRemoval = $event"
      />
    </div>

    <main class="body">
      <ActivityRail
        v-if="surfaceMode !== 'pulls'"
        :active="activeMode"
        :has-target="store.targetWorktreePath !== null"
        @select="selectMode"
      />

      <ReviewInbox v-if="surfaceMode === 'pulls'" :snapshot="inbox" :selected="selectedInboxKey" :closed-as="store.view?.closedAs" :service-unavailable="store.serviceStatus.state === 'unreachable' || store.serviceStatus.state === 'incompatible'" :scope="scope" :expanded="expanded" @select="selectInbox" @refresh="refreshInbox(); store.checkService(); refreshReview()" @toggle="expanded = !expanded" />
      <WorkbenchSidebar
        v-if="treeVisible && activeMode !== 'settings' && surfaceMode !== 'pulls'"
        :store="store"
        :mode="surfaceMode"
        :icon-theme="editorSettings.settings.workbench.iconTheme"
        :typography="treeTypography"
        :jump-targets="treeJump.targetsByPath.value"
        @select-pr="openPr"
      />

      <div class="content">
        <SettingsPane
          v-if="activeMode === 'settings'"
          :store="editorSettings"
          :initial-category="settingsCategory"
          @connected="onConnected"
          @close="closeSettings"
        />

        <LocalSurface
          v-if="surfaceMode !== 'pulls'"
          :store="store"
          :editor-settings="editorSettings.settings.editor"
          :mode="surfaceMode"
          :repo-name="repoName"
          :unconfigured="unconfigured"
          @choose-repo="chooseRepo($event)"
          @connect-service="openSettings('connection')"
        />
        <ReviewSurface
          v-else
          ref="reviewSurface"
          v-model:drawer-open="drawerOpen"
          :store="store"
          :editor-settings="editorSettings.settings.editor"
          :repo-name="repoName"
          :inbox-empty="inbox !== null && !store.view"
          :note-draft="noteDraft"
          :note-focus-request="noteFocusRequest"
          :inbox-row="selectedRow"
          @choose-repo="chooseRepo()"
          @add-note="openNote"
        >
          <template #files>
            <WorkbenchSidebar
              v-if="treeVisible && store.view"
              :store="store" mode="pulls" files-only
              :icon-theme="editorSettings.settings.workbench.iconTheme"
              :typography="treeTypography" :jump-targets="treeJump.targetsByPath.value"
              @select-pr="openPr"
            />
          </template>
        </ReviewSurface>
        <ReviewFooter v-if="surfaceMode === 'pulls' && store.view" :done="store.progress().done" :total="store.progress().total" :disabled="completion.action === 'none'" :detail="completion.detail" :label="completion.label" @finish="finishReview" />
        <div v-if="store.error" class="error-banner" role="alert">
          <span>{{ store.error }}</span>
          <button aria-label="Dismiss" title="Dismiss" @click="store.dismissError()"><X :size="14" /></button>
        </div>
      </div>
    </main>

    <StatusBar
      :store="store"
      :tree-visible="treeVisible"
      :is-development="api.initialWindowState.isDevelopment"
      :worktree-label="api.initialWindowState.worktreeLabel"
      :zoom-level="zoomLevel"
      @toggle-tree="treeVisible = !treeVisible"
      @change-zoom="changeZoom"
      @open-zoom-settings="openSettings('workbench')"
      @change-server="changeServer"
    />
    <ServerChoiceDialog />
    <KeymapHelp v-if="helpOpen" @close="helpOpen = false" />
    <QuickFilePicker
      v-if="quickFileOpen && store.view"
      :files="store.view.files"
      :selected-path="store.selectedPath"
      :icon-theme="editorSettings.settings.workbench.iconTheme"
      @select="selectQuickFile"
      @close="quickFileOpen = false"
    />
    <ConfirmDialog
      :open="repoPendingRemoval !== null"
      title="Remove repository?"
      detail="This removes the repository from Gander. It does not delete any checkout or worktree from disk."
      confirm-label="Remove repository"
      @confirm="confirmRemoveRepo"
      @cancel="repoPendingRemoval = null"
    />
  </div>
</template>

<style scoped>
.app { display: grid; grid-template-rows: auto 1fr auto; height: 100%; }
.top-stack { min-width: 0; }
.error-banner { position: absolute; z-index: 6; inset: auto 12px 12px auto; box-sizing: border-box; max-width: calc(100% - 24px); display: flex; align-items: start; gap: 10px; background: var(--panel-background); color: var(--danger); padding: 8px 14px; font-size: 12px; border: 1px solid var(--danger); border-radius: var(--radius-md); }
.error-banner span { max-height: 25vh; overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap; }
.error-banner button { flex: none; display: flex; border: 0; background: none; color: inherit; cursor: pointer; }
.body { display: flex; min-height: 0; }
.content { position: relative; flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.content > .settings-pane { position: absolute; inset: 0; z-index: 5; background: var(--workbench-background); }
</style>
