<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowReactive, shallowRef, watch } from "vue";
import { ArrowLeft, X } from "@lucide/vue";
import type { Note, OpenTarget, PrView } from "@gander/shared";
import type { InboxKey, InboxRow, InboxSnapshot } from "../../inbox.js";
import { effectiveTreeTypography } from "../../settings.js";
import { api } from "./api.js";
import { createStore, readable } from "./store.js";
import { createEditorSettingsStore } from "./editor-settings-store.js";
import type { Command } from "./keymap.js";
import { currentLine, revealLine } from "./selection.js";
import type { NoteDraft, NoteTarget } from "./selection.js";
import { useReviewKeyboard } from "./composables/use-review-keyboard.js";
import { useWindowZoom } from "./composables/use-window-zoom.js";
import { useBackgroundRefresh } from "./composables/use-background-refresh.js";
import {
  defaultWidth, dismissFloating, hide, isDocked, isFloating, isOnTop, isVisible, maxWidth, MIN_WIDTH, moveView, other, panels,
  RAIL_WIDTH, resetPanels, setKeep, setWidth, show, toggleSide, VIEW_IDS, VIEW_LABEL, viewsOn, type Side, type ViewId, type SettingsCategory,
} from "./panels.js";
import { drag } from "./panel-drag.js";
import { age, clock, finishedAt, sectionOf, shortRepo, stillOpen } from "./pull-words.js";
import { lastOpen, rememberOpen, rememberPath, reviewId, type OpenReview } from "./resume.js";
import { cursor, remainingOnly, revealReviewFile } from "./tree-nav.js";
import ContextMenu, { type MenuItem } from "./components/ContextMenu.vue";
import ConfirmDialog from "./components/ConfirmDialog.vue";
import DiffPane from "./components/DiffPane.vue";
import EmptyEditor from "./components/EmptyEditor.vue";
import FinishBar from "./components/FinishBar.vue";
import FullFilePane from "./components/FullFilePane.vue";
import HoverName from "./components/HoverName.vue";
import KeymapHelp from "./components/KeymapHelp.vue";
import LocalView from "./components/LocalView.vue";
import PanelRail from "./components/PanelRail.vue";
import PullRequestPicker from "./components/PullRequestPicker.vue";
import PullRequestsView from "./components/PullRequestsView.vue";
import QuickFilePicker from "./components/QuickFilePicker.vue";
import ReviewEditor from "./components/ReviewEditor.vue";
import ReviewView from "./components/ReviewView.vue";
import SettingsPane from "./components/SettingsPane.vue";
import ServerChoiceDialog from "./components/ServerChoiceDialog.vue";
import Splitter from "./components/Splitter.vue";
import StatusBar from "./components/StatusBar.vue";
import TopBar from "./components/TopBar.vue";

// The review and the checkout beside it are two open things, so each has its own store:
// looking something up in Explorer never closes the review.
const store = createStore(api);
const local = createStore(api);
const editorSettings = createEditorSettingsStore(api, api.initialWindowState.colorTheme);
const { level: zoomLevel, change: changeZoom } = useWindowZoom(api);
const integratedTitleBar = api.initialWindowState.windowStyle === "integrated-titlebar";
const treeTypography = computed(() => effectiveTreeTypography(editorSettings.settings));
const iconTheme = computed(() => editorSettings.settings.workbench.iconTheme);

// Refs to components inside a v-for arrive as arrays, so the list is held by hand.
const pullsView = shallowRef<InstanceType<typeof PullRequestsView> | null>(null);
const localViews: Record<"explorer" | "changes", InstanceType<typeof LocalView> | null> = { explorer: null, changes: null };
function showLocal(view: "explorer" | "changes"): void {
  settingsOpen.value = false;
  show(view);
  void nextTick(() => localViews[view]?.focus());
}
const editor = ref<InstanceType<typeof ReviewEditor> | null>(null);
/** What the editor area holds. Changing the side bar never changes it; opening a file does. */
const reading = shallowRef<"review" | "explorer" | "changes">("review");
const settingsOpen = ref(false);
const settingsCategory = shallowRef<SettingsCategory>("workbench");
const drawerOpen = ref(false);
const helpOpen = ref(false);
const quickFileOpen = shallowRef(false);
const pickerOpen = shallowRef(false);

function arriveReviewFile(path?: string | null, line?: number | null, reveal = false): void {
  settingsOpen.value = false;
  reading.value = "review";
  if (path === undefined || path === null) return;
  reopening.value = null;
  if (reveal) revealReviewFile(path);
  else cursor.value = path;
  store.select(path);
  if (line !== undefined && line !== null) revealLine(path, line);
}

function arriveLocalFile(view: "explorer" | "changes", path?: string): void {
  reopening.value = null;
  settingsOpen.value = false;
  reading.value = view;
  local.localSurface = view;
  if (path !== undefined) local.select(path);
}

// ---- The list ---------------------------------------------------------------------------
const inbox = shallowRef<InboxSnapshot | null>(null);
const checking = ref(false);
const checkedAt = ref<number | null>(null);
const now = ref(Date.now());
const checkedText = computed(() => {
  if (checking.value) return "Checking…";
  if (checkedAt.value === null) return "";
  if (now.value - checkedAt.value < 20_000) return "Just now";
  return new Date(checkedAt.value).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
});
const rows = computed(() => inbox.value?.rows ?? []);
const inboxCountsKnown = computed(() => rows.value.length > 0 || Object.values(inbox.value?.repositories ?? {}).some(source => source.observedAt !== null));
const openCount = computed(() => rows.value.filter(stillOpen).length);
const needsRows = computed(() => rows.value.filter(row => sectionOf(row) === "needs"));
const viewer = computed(() => inbox.value?.viewer ?? null);
const same = (a: InboxKey | null, b: InboxKey | null): boolean => !!a && !!b && a.repoId === b.repoId && a.prNumber === b.prNumber;
const keyOf = (row: InboxKey): InboxKey => ({ repoId: row.repoId, prNumber: row.prNumber });
const rowFor = (key: InboxKey | null): InboxRow | null => rows.value.find(row => same(row, key)) ?? null;

function applyInbox(snapshot: InboxSnapshot): void {
  if (inbox.value && snapshot.sequence < inbox.value.sequence) return;
  const repoId = reopening.value?.key.repoId ?? "";
  const source = snapshot.repositories[repoId];
  const observed = snapshot.liveRepositories[repoId];
  const live = observed !== undefined && source?.error === null && source.observedAt === observed;
  const retry = live && observed !== inbox.value?.liveRepositories[repoId];
  inbox.value = snapshot;
  void reopenLast(live, retry);
}
async function readInbox(kind: "all" | "service" | "force"): Promise<void> {
  try {
    const snapshot = await api.refreshInbox(kind);
    applyInbox(snapshot);
    const observed = Object.values(snapshot.repositories).flatMap(source => source.observedAt === null ? [] : [source.observedAt]);
    if (observed.length) checkedAt.value = Math.max(...observed);
    now.value = Date.now();
  } catch (error) { store.error = readable((error as Error).message); }
}
watch(() => store.serviceStatus, (status, previous) => {
  if (status.state !== "connected" && status.state !== "newer") return;
  if (previous.state === "unreachable" || previous.state === "incompatible" || previous.recoveryGeneration !== status.recoveryGeneration) {
    void readInbox("all");
  }
});
/** A person pressing refresh: it always reads again, and says so. */
let queuedRefresh = false;
async function refreshAll(): Promise<void> {
  if (checking.value) { queuedRefresh = true; return; }
  checking.value = true;
  try {
    do {
      queuedRefresh = false;
      await Promise.all([readInbox("force"), refreshReview(), new Promise(resolve => setTimeout(resolve, 450))]);
    } while (queuedRefresh);
  } finally { checking.value = false; }
}

// ---- The review ------------------------------------------------------------------------
const openKey = computed<InboxKey | null>(() => store.inboxPreview?.key ?? (store.currentRepoId && store.view ? { repoId: store.currentRepoId, prNumber: store.view.pr.number } : null));
const openRow = computed(() => rowFor(openKey.value));
const openPull = computed(() => store.inboxPreview?.pr ?? store.view?.pr ?? null);
const reviewOpen = computed(() => openKey.value !== null);
const nameOf = (key: InboxKey): string => `${shortRepo(key.repoId)} #${key.prNumber}`;

/** The review that was open when the window closed. It opens again by itself, with the panels as they were. */
const reopening = shallowRef<OpenReview | null>(lastOpen());
async function reopenLast(live: boolean, retry: boolean): Promise<void> {
  const saved = reopening.value;
  const row = saved && rowFor(saved.key);
  if (!row) { if (live) nothingToReopen(); return; }
  if (!stillOpen(row)) { nothingToReopen(); return; }
  const key = keyOf(row);
  if (same(openKey.value, key)) {
    if (!retry || store.openingPrNumber !== null) return;
  } else arriveReviewFile();
  await store.openInbox(key, row.pr);
  if (reopening.value !== saved) return;
  if (store.view?.closedAs) { nothingToReopen(); return; }
  if (store.inboxPreview !== null) return;
  reopening.value = null;
  remember(key);
}
/** It was merged or closed meanwhile, so the list is where to go on from. */
function nothingToReopen(): void {
  if (!reopening.value) return;
  if (same(openKey.value, reopening.value.key)) store.leaveReview();
  reopening.value = null;
  rememberOpen(null);
  hide("review");
  showList();
}

async function openReview(row: InboxRow, via: "choice" | "history" = "choice"): Promise<void> {
  const key = keyOf(row);
  reopening.value = null;
  arriveReviewFile();
  if (via === "choice") remember(key);
  if (same(key, openKey.value) && via === "history") { enterReview(); return; }
  // A note that was being written comes back with its review; the drawer opens for it.
  if (!same(key, openKey.value)) drawerOpen.value = false;
  const opening = store.openInbox(key, row.pr);
  enterReview();
  await opening;
}
async function openExternalTarget(target: OpenTarget): Promise<void> {
  reopening.value = null;
  const repos = await api.listRepos().catch(error => { store.error = readable((error as Error).message); return []; });
  if (!repos.some(repo => repo.repoId === target.repoId)) return;
  if (target.prNumber === null) {
    if (localOpening) await localOpening;
    const worktrees = await api.listWorktrees(target.repoId).catch(() => []);
    if (worktrees.length) {
      await openCheckout(target.repoId);
      if (local.currentRepoId === target.repoId && local.targetWorktreePath && local.localView?.worktree.path === local.targetWorktreePath) {
        arriveLocalFile("explorer");
        showLocal("explorer");
        return;
      }
    }
    arriveReviewFile();
    await api.inboxSnapshot().then(applyInbox).catch(() => { /* The force read below reports failures. */ });
    pullsView.value?.clearHeld();
    pullsView.value?.filterRepository(target.repoId);
    showList();
    await readInbox("force");
    return;
  }
  const key = { repoId: target.repoId, prNumber: target.prNumber };
  const row = rowFor(key);
  if (row) { await openReview(row); return; }
  remember(key);
  arriveReviewFile();
  enterReview();
  await store.openInbox(key);
  // A CLI open can have just registered the repository. The targeted review
  // opens independently, then the inbox reads the current registration set.
  void readInbox("all");
}
/** The list steps aside and the files take the side bar, wherever each of them lives. */
function enterReview(): void {
  if (!panels.keep.pulls) hide("pulls");
  show("review");
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}
function showList(filter = false): void {
  settingsOpen.value = false;
  show("pulls");
  if (filter) pullsView.value?.focusFilter(); else void pullsView.value?.focus();
}
const listCoversReview = computed(() => isOnTop("pulls") && (panels.side.pulls === panels.side.review || !panels.keep.pulls));
function leaveList(): boolean {
  if (!reviewOpen.value) return false;
  if (listCoversReview.value) enterReview();
  else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  return true;
}
function toggleList(): void {
  const inList = !!document.activeElement?.closest(".pulls-view");
  if (isOnTop("pulls") && reviewOpen.value && (inList || listCoversReview.value)) leaveList();
  else showList();
}
watch(() => [openKey.value, store.selectedPath] as const, ([key, path]) => {
  if (key && path && store.currentRepoId === key.repoId && store.view?.pr.number === key.prNumber) rememberPath(reviewId(key), path);
});
watch(openKey, (key, before) => {
  if (same(key, before ?? null)) return;
  quickFileOpen.value = false;
  rememberOpen(key && openPull.value ? { key, title: openPull.value.title } : null);
});
watch([openKey, openPull], ([key, pull]) => { document.title = key && pull ? `${nameOf(key)} ${pull.title} - Gander` : "Gander"; }, { immediate: true });

// ---- Back and forward between reviews ---------------------------------------------------
const trail = ref<InboxKey[]>([]);
const trailAt = ref(-1);
function remember(key: InboxKey): void {
  if (same(trail.value[trailAt.value] ?? null, key)) return;
  trail.value = [...trail.value.slice(0, trailAt.value + 1), key].slice(-50);
  trailAt.value = trail.value.length - 1;
}
/** With nothing open, Back returns to the last review rather than the one before it. */
function neighbour(step: -1 | 1): number | null {
  if (step === -1 && !reviewOpen.value) return trail.value[trailAt.value] && rowFor(trail.value[trailAt.value]!) ? trailAt.value : null;
  for (let at = trailAt.value + step; at >= 0 && at < trail.value.length; at += step) if (rowFor(trail.value[at]!)) return at;
  return null;
}
const backAt = computed(() => neighbour(-1));
const forwardAt = computed(() => neighbour(1));
const label = (at: number | null): string | null => at === null ? null : nameOf(trail.value[at]!);
function go(at: number | null): void {
  const row = at === null ? null : rowFor(trail.value[at]!);
  if (!row || at === null) return;
  trailAt.value = at;
  void openReview(row, "history");
}

// ---- Finishing -------------------------------------------------------------------------
const id = (key: InboxKey): string => reviewId(key);
/** The order of what needs him as it stood while this review was in it. */
let order: string[] = [];
watch([needsRows, openKey], ([needs, key]) => {
  const ids = needs.map(id);
  if (!key || ids.includes(id(key))) order = ids;
}, { immediate: true });
/** The next one down the list, going round to the top after the last. */
const nextRow = computed<InboxRow | null>(() => {
  const key = openKey.value;
  const waiting = needsRows.value.filter(row => !same(row, key));
  if (!key || !waiting.length) return waiting[0] ?? null;
  const from = order.indexOf(id(key));
  const after = [...order.slice(from + 1), ...order.slice(0, Math.max(0, from))];
  return after.map(name => waiting.find(row => id(row) === name)).find(row => row !== undefined) ?? waiting[0] ?? null;
});
watch(() => nextRow.value && id(nextRow.value), () => {
  if (nextRow.value) void api.prepareInboxPr(keyOf(nextRow.value)).catch(error => { console.warn("Could not prepare named next review", readable((error as Error).message)); });
});
const answersLeft = computed(() => store.view?.notes.filter(note => note.state === "addressed").length ?? 0);
const complete = computed(() => !!store.view && store.view.files.every(file => file.checked) && answersLeft.value === 0);
const handoffRevision = computed(() => openRow.value?.review?.handoffState.revision ?? 0);
const headSha = computed(() => store.view?.reviewHeadSha ?? store.view?.pr.headSha ?? "");
/** When this review was finished, as the review server has it; null until then, and again once reopened. */
const doneAt = computed(() => complete.value && openRow.value?.review?.finish?.headSha === headSha.value ? finishedAt(openRow.value) : null);
const finished = computed(() => doneAt.value === null ? null : { ago: age(doneAt.value, now.value), at: clock(doneAt.value) });
const canReopen = computed(() => {
  const status = store.serviceStatus;
  return (status.state === "connected" || status.state === "newer") && Number(status.serviceVersion.match(/^0\.11\.(\d+)/)?.[1]) >= 4 && !store.view?.closedAs;
});
function reopenFinished(): void {
  const version = openRow.value?.review?.reviewVersion;
  if (canReopen.value && version !== undefined) void store.reopenReview(version);
}
const blocked = computed(() => {
  if (store.view?.closedAs) return store.view.closedAs === "merged" ? "This pull request was merged" : "This pull request was closed";
  if (finished.value) return "";
  if (noteDraft.value) return "Save or discard your note first";
  if (store.serviceStatus.state === "unreachable" || store.serviceStatus.state === "incompatible") return "The review server cannot be reached";
  return "";
});
const working = computed(() => store.openingPrNumber !== null || store.busy || store.writingReview);
const attention = ref(0);
async function finish(then: "next" | "list"): Promise<void> {
  const view = store.view, key = openKey.value;
  if (!view || !key || reading.value !== "review") return;
  if (!complete.value) { attention.value += 1; return; }
  if (blocked.value || store.openingPrNumber !== null || store.writingReview) return;
  const next = then === "next" ? nextRow.value : null;
  if (!finished.value) {
    const done = await store.finishInbox({
      key, reviewSessionId: view.reviewSessionId!, headSha: headSha.value, baseSha: view.pr.baseSha,
      ...(next ? { nextKey: keyOf(next) } : {}),
      reviewVersion: openRow.value?.review?.reviewVersion ?? 0, handoffRevision: handoffRevision.value,
      notes: JSON.parse(JSON.stringify(view.notes)), files: JSON.parse(JSON.stringify(view.files)),
    });
    if (!done) { await store.refresh(); void readInbox("service"); return; }
    void readInbox("service");
    if (next) {
      if (same(openKey.value, keyOf(next))) {
        remember(keyOf(next));
        if (!isOnTop("pulls")) enterReview();
      }
      return;
    }
    if (!same(openKey.value, key)) return;
  }
  if (next) { await openReview(next); return; }
  store.leaveReview();
  hide("review");
  showList();
}

// ---- Notes -----------------------------------------------------------------------------
const noteDrafts = shallowReactive(new Map<string, NoteDraft>());
const draftRecords = new Map<string, { captured: string; target: NoteTarget; text: string }>();
const draftStorageKey = "gander.note-drafts";
try {
  for (const [key, value] of JSON.parse(localStorage.getItem(draftStorageKey) ?? "[]") as [string, { captured: string; target: NoteTarget; text: string }][]) {
    draftRecords.set(key, value);
  }
} catch (error) { store.error = `Could not restore note drafts: ${readable((error as Error).message)}`; }
function persistDraftText(): void {
  try { localStorage.setItem(draftStorageKey, JSON.stringify([...draftRecords])); }
  catch (error) { store.error = `Could not save draft locally: ${readable((error as Error).message)}`; }
}
const capturing = new Set<string>();
const noteFocusRequest = shallowRef(0);
const draftKey = computed(() => {
  const key = openKey.value, view = store.view;
  return key && view?.reviewServerKey && store.currentRepoId === key.repoId && view.pr.number === key.prNumber
    ? JSON.stringify([id(key), view.reviewServerKey]) : null;
});
const noteDraft = computed(() => draftKey.value ? noteDrafts.get(draftKey.value) ?? null : null);
watch(noteDraft, draft => { if (draft) drawerOpen.value = true; });
/** Opens the note editor. Without a target, the note lands on wherever the reviewer is. */
async function openNote(target?: NoteTarget): Promise<void> {
  const key = draftKey.value;
  if (!key || !store.view || reading.value !== "review" || store.openingPrNumber !== null || store.view.serviceStateFresh === false) return;
  drawerOpen.value = true;
  noteFocusRequest.value += 1;
  if (noteDraft.value || capturing.has(key)) return;
  const anchor = target ?? { path: store.selectedPath, line: store.selectedPath === null ? null : currentLine.value };
  capturing.add(key);
  const captured = await store.captureNoteDraft(anchor).finally(() => capturing.delete(key));
  if (!captured) return;
  restoreDraft(key, { captured, target: anchor, text: "" });
}

function restoreDraft(key: string, record: { captured: string; target: NoteTarget; text: string }): void {
  const { captured, target } = record;
  const draft = reactive<NoteDraft>({
    reviewKey: key, target, text: record.text, saving: false,
    async save() {
      const text = draft.text.trim();
      if (!text || draft.saving || draft !== noteDraft.value) return;
      draft.saving = true;
      try { if (await store.saveNoteDraft(captured, text) && noteDrafts.get(key) === draft) forgetDraft(); }
      finally { draft.saving = false; }
    },
    discard() {
      if (draft.saving) return;
      void api.discardNoteDraft(captured).then(() => forgetDraft(), error => { store.error = readable((error as Error).message); });
    },
  });
  function forgetDraft(): void {
    if (noteDrafts.get(key) !== draft) return;
    noteDrafts.delete(key);
    draftRecords.delete(key);
    stopWatching();
    persistDraftText();
  }
  const stopWatching = watch(() => draft.text, text => {
    draftRecords.set(key, { captured, target, text });
    persistDraftText();
  }, { flush: "sync" });
  noteDrafts.set(key, draft);
  draftRecords.set(key, record);
  persistDraftText();
}
for (const [key, record] of draftRecords) restoreDraft(key, record);
/** An answer is shown at its line. Only a note on the whole pull request needs the drawer. */
function goToNote(note: Note): void {
  reopening.value = null;
  arriveReviewFile(note.path, note.line, true);
  if (note.path === null) drawerOpen.value = true;
}
function selectQuickFile(path: string): void {
  quickFileOpen.value = false;
  arriveReviewFile(path, null, true);
}

// ---- Checkouts on this machine ----------------------------------------------------------
let localOpening: Promise<void> | null = null;
async function openCheckout(repoId: string): Promise<void> {
  await local.selectRepo(repoId);
  if (local.targetRepoId === repoId && local.targetWorktreePath) await local.openLocal(local.targetWorktreePath);
}
async function chooseRepo(expectedRepoId?: string): Promise<void> {
  if (!await local.chooseLocalRepo(expectedRepoId)) return;
  if (local.targetWorktreePath) await local.openLocal(local.targetWorktreePath);
  void readInbox("force");
}
const repoPendingRemoval = ref<string | null>(null);
async function confirmRemoveRepo(): Promise<void> {
  const repoId = repoPendingRemoval.value;
  repoPendingRemoval.value = null;
  if (repoId === null) return;
  await local.removeRepo(repoId);
  if (openKey.value?.repoId === repoId) { store.leaveReview(); showList(); }
  void readInbox("force");
}
function ensureLocal(): void {
  if (local.targetRepoId || localOpening) return;
  localOpening = (async () => {
    const repos = await api.listRepos();
    const wanted = repos.find(repo => repo.repoId === store.currentRepoId) ?? repos[0];
    if (wanted) await openCheckout(wanted.repoId);
  })().catch(error => { local.error = readable((error as Error).message); }).finally(() => { localOpening = null; });
}
async function openProjects(at: { x: number; y: number }, keyboard: boolean): Promise<void> {
  const loading = { at, keyboard, label: "Projects", items: [{ kind: "item" as const, label: "Finding repositories…", disabled: true, run: () => {} }] };
  menu.value = loading;
  const items: MenuItem[] = [];
  let repos: Awaited<ReturnType<typeof api.listRepos>> = [];
  try {
    repos = await api.listRepos();
  } catch (error) {
    items.push({ kind: "item", label: "Could not list repositories", title: readable((error as Error).message), disabled: true, run: () => {} });
  }
  if (menu.value !== loading) return;
  const current = local.targetRepoId;
  items.push(...repos.map((repo): MenuItem => ({ kind: "item", label: shortRepo(repo.repoId), checked: repo.repoId === current, run: () => { if (repo.repoId !== current) void openCheckout(repo.repoId); } })));
  items.push({ kind: "separator" }, { kind: "item", label: "Open Repository…", run: () => { void chooseRepo(); } });
  if (current) items.push({ kind: "item", label: "Locate Checkout…", run: () => { void chooseRepo(current); } }, { kind: "item", label: "Remove Repository…", run: () => { repoPendingRemoval.value = current; } });
  const opened = { items, at, keyboard, label: "Projects" };
  menu.value = current ? { ...opened, items: [...items, { kind: "separator" }, { kind: "item", label: "Finding checkouts…", disabled: true, run: () => {} }] } : opened;
  const pending = menu.value;
  if (!current) return;
  const checkouts: MenuItem[] = [];
  try {
    const worktrees = await api.listWorktrees(current);
    for (const tree of worktrees) {
      checkouts.push({ kind: "item", label: tree.branch ?? tree.headSha.slice(0, 8), checked: tree.path === local.targetWorktreePath, run: () => { void local.openLocal(tree.path); } });
      for (const row of rows.value.filter(row => row.repoId === current && tree.branch !== null && row.pr.headRef === tree.branch && stillOpen(row))) {
        checkouts.push({ kind: "item", label: `#${row.prNumber} ${row.pr.title}`, hint: tree.branch ?? "", run: () => { void openReview(row); } });
      }
    }
    if (!worktrees.length) checkouts.push({ kind: "item", label: "No checkouts found", disabled: true, run: () => {} });
  } catch (error) {
    checkouts.push({ kind: "item", label: "Git could not list the checkouts", title: readable((error as Error).message), disabled: true, run: () => {} });
  }
  if (menu.value !== pending) return;
  if (local.targetRepoId !== current) { void openProjects(at, keyboard); return; }
  menu.value = { ...opened, items: [...items, { kind: "separator" }, ...checkouts] };
}

// ---- Panels ----------------------------------------------------------------------------
const menu = shallowRef<{ items: MenuItem[]; at: { x: number; y: number }; keyboard: boolean; label: string } | null>(null);
const left = computed(() => viewsOn("left"));
const right = computed(() => viewsOn("right"));
const railKeys: Partial<Record<ViewId, string>> = { pulls: "Q", explorer: "Ctrl+Shift+E", changes: "Ctrl+Shift+G" };
const sideShown = (side: Side): boolean => panels.docked[side] !== null || panels.floating[side] !== null;
watch(() => [isVisible("explorer"), isVisible("changes")], ([explorer, changes]) => { if (explorer || changes) ensureLocal(); }, { immediate: true });
function chooseView(view: ViewId): void {
  if (settingsOpen.value) { settingsOpen.value = false; if (isOnTop(view)) return; }
  if (isOnTop(view)) hide(view);
  else if (view === "pulls") showList();
  else show(view);
}
function fallback(side: Side): ViewId | null {
  if (reviewOpen.value && panels.side.review === side) return "review";
  if (panels.side.pulls === side) return "pulls";
  return viewsOn(side)[0] ?? null;
}
function toggle(side: Side): void { toggleSide(side, fallback(side)); }
function move(view: ViewId, to: Side, index: number | null): void {
  moveView(view, to, index, side => {
    if (reviewOpen.value) return view !== "review" && panels.side.review === side ? "review" : null;
    return panels.side.pulls === side ? "pulls" : null;
  });
}
function reset(): void { resetPanels(reviewOpen.value ? "review" : "pulls"); }
function openMenu(view: ViewId, at: { x: number; y: number }, keyboard: boolean): void {
  const to = other(panels.side[view]);
  menu.value = { at, keyboard, label: VIEW_LABEL[view], items: [
    { kind: "item", label: to === "right" ? "Move to Right Side" : "Move to Left Side", run: () => move(view, to, null) },
    { kind: "separator" },
    { kind: "item", label: "Keep Open", checked: panels.keep[view], run: () => setKeep(view, true) },
    { kind: "item", label: "Show Only While in Use", checked: !panels.keep[view], run: () => setKeep(view, false) },
    { kind: "separator" },
    { kind: "item", label: "Reset Panel Layout", run: reset },
  ] };
}
/** A docked view sits in the row; one shown only while in use lies over the code. */
function hostStyle(view: ViewId): Record<string, string> {
  const side = panels.side[view];
  const width = `${Math.min(panels.width[side] ?? defaultWidth(), maxWidth())}px`;
  return isFloating(view) ? { width, [side]: `${RAIL_WIDTH}px` } : { width, order: side === "left" ? "1" : "3" };
}
const shown = (view: ViewId): boolean => isFloating(view) || isDocked(view);
function onPointerDown(event: PointerEvent): void {
  const target = event.target as HTMLElement;
  if (target.closest(".view-host.floating, .rail, .context-menu, dialog, .top-bar .layout")) return;
  dismissFloating();
}

// ---- Settings --------------------------------------------------------------------------
function openSettings(category: SettingsCategory = "workbench"): void { settingsCategory.value = category; settingsOpen.value = true; }
async function changeServer(repoId: string): Promise<void> {
  try { await api.changeRepoServer(repoId); }
  catch (error) { store.error = readable((error as Error).message); }
}
async function onConnected(): Promise<void> { await store.checkService(); void readInbox("force"); }

// ---- Keys and commands -----------------------------------------------------------------
function backToReview(): boolean {
  if (reading.value === "review") return false;
  arriveReviewFile();
  return true;
}
function dismiss(): boolean {
  if (settingsOpen.value) { settingsOpen.value = false; return true; }
  if (dismissFloating()) return true;
  if (backToReview()) return true;
  if (drawerOpen.value) { drawerOpen.value = false; return true; }
  return listCoversReview.value && leaveList();
}
function run(command: Command): boolean {
  switch (command) {
    case "toggle-inbox": toggleList(); return true;
    case "filter-inbox": showList(true); return true;
    case "refresh-reviews": void refreshAll(); return true;
    case "switch-review": pickerOpen.value = true; return true;
    case "go-back": go(backAt.value); return true;
    case "go-forward": go(forwardAt.value); return true;
    case "toggle-tree": toggle("left"); return true;
    case "toggle-right": toggle("right"); return true;
    case "show-explorer": showLocal("explorer"); return true;
    case "show-changes": showLocal("changes"); return true;
    case "finish-review": void finish(nextRow.value ? "next" : "list"); return true;
    case "finish-to-list": void finish("list"); return true;
    default: return false;
  }
}
function onMenuCommand(command: string): void {
  if (command === "open-repo") void chooseRepo();
  else if (command === "list") showList();
  else if (command === "review" || command === "explorer" || command === "changes") { settingsOpen.value = false; show(command); }
  else if (command === "switch") pickerOpen.value = true;
  else if (command === "left" || command === "right") toggle(command);
  else if (command === "reset") reset();
}
const reviewShown = computed({ get: () => isOnTop("review"), set: () => { /* The rail decides. */ } });
const treeJump = useReviewKeyboard({
  store,
  mode: () => settingsOpen.value ? "settings" : reading.value === "review" ? "pulls" : reading.value,
  treeVisible: reviewShown,
  drawerOpen, helpOpen,
  diff: () => editor.value,
  captureNote: () => { void openNote(); },
  openQuickFile: () => { if (store.view) quickFileOpen.value = true; },
  openReviewFile: path => arriveReviewFile(path),
  run,
  dismissPanel: dismiss,
});

// A poll may finish after the pointer has moved onto a file or the reader has
// focused the tree. Defer its visual replacement until those surfaces are idle.
let reviewPointer = false;
const inReviewSurface = (element: Element | null): boolean => !!element?.closest(".review-view, .review-editor");
const displayedReviewRow = shallowRef<InboxRow | null>(null);
const reviewIdle = (): boolean => !reviewPointer && !inReviewSurface(document.activeElement);
function releaseReviewRow(): void {
  if (reviewIdle()) displayedReviewRow.value = openRow.value;
}
watch(openRow, row => {
  if (!row || !displayedReviewRow.value || !same(row, displayedReviewRow.value) || reviewIdle()) displayedReviewRow.value = row;
});
function canRefreshReview(view: PrView): boolean {
  if (reviewIdle()) return true;
  const current = store.view;
  if (!current || current.closedAs !== view.closedAs || current.files.length !== view.files.length || JSON.stringify(current.notes) !== JSON.stringify(view.notes)) return false;
  return current.files.every((file, index) => {
    const next = view.files[index];
    return next && file.path === next.path && file.baseHash === next.baseHash && file.headHash === next.headHash && (!remainingOnly.value || file.checked === next.checked);
  });
}
const refreshReview = useBackgroundRefresh(store, () => store.view !== null, canRefreshReview);
const stops: (() => void)[] = [];
onMounted(() => {
  // What was open opens again, as it does in VS Code and JetBrains. With nothing open, the list does.
  if (!reopening.value) {
    if (isDocked("review")) hide("review");
    showList();
  }
  void editorSettings.load();
  void store.checkService();
  void store.loadGithubViewedSync();
  stops.push(api.onInboxChanged(applyInbox), api.onOpenTarget(target => { void openExternalTarget(target); }), api.onOpenSettings(() => openSettings()), api.onCommand(onMenuCommand), api.onServersChanged(() => {
    // A person's routing change supersedes the old server's held publication.
    pullsView.value?.clearHeld();
    void store.reloadReviewServer();
    void api.inboxSnapshot().then(applyInbox).catch(() => {}).then(() => readInbox("force"));
  }));
  const list = setInterval(() => void readInbox("all"), 120_000);
  const service = setInterval(() => void readInbox("service"), 30_000);
  const clock = setInterval(() => { now.value = Date.now(); }, 5_000);
  const onFocus = (): void => { void readInbox("all"); };
  const pointer = (event: PointerEvent): void => { reviewPointer = inReviewSurface(event.target as Element); releaseReviewRow(); };
  const pointerOut = (event: PointerEvent): void => { if (!event.relatedTarget) { reviewPointer = false; releaseReviewRow(); } };
  const focusOut = (): void => { void nextTick(releaseReviewRow); };
  window.addEventListener("focus", onFocus);
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointerover", pointer);
  window.addEventListener("pointerout", pointerOut);
  window.addEventListener("focusout", focusOut);
  stops.push(() => { clearInterval(list); clearInterval(service); clearInterval(clock); window.removeEventListener("focus", onFocus); window.removeEventListener("pointerdown", onPointerDown, true); window.removeEventListener("pointerover", pointer); window.removeEventListener("pointerout", pointerOut); window.removeEventListener("focusout", focusOut); });
  void api.initialTarget().then(async target => {
    if (target) await openExternalTarget(target);
    else await api.inboxSnapshot().then(applyInbox).catch(() => { /* The read below reports it. */ });
    await readInbox("all");
    if (reopening.value && !rowFor(reopening.value.key)) nothingToReopen();
    await nextTick();
    if (isOnTop("pulls") && document.activeElement === document.body) void pullsView.value?.focus();
  });
});
onBeforeUnmount(() => stops.forEach(stop => stop()));
</script>

<template>
  <div class="app">
    <TopBar
      :project="openKey ? nameOf(openKey) : reopening ? nameOf(reopening.key) : null" :title="openPull?.title ?? reopening?.title ?? null" :review-key="openKey ? JSON.stringify([openKey.repoId, openKey.prNumber]) : null" :needs="inboxCountsKnown ? needsRows.length : null" :open="inboxCountsKnown ? openCount : null"
      :back="label(backAt)" :forward="label(forwardAt)" :left-open="sideShown('left')" :right-open="sideShown('right')" :has-left="left.length > 0" :has-right="right.length > 0"
      :picker-open="pickerOpen" :integrated-title-bar="integratedTitleBar"
      @pick="pickerOpen = true" @back="go(backAt)" @forward="go(forwardAt)" @toggle-left="toggle('left')" @toggle-right="toggle('right')"
    />

    <main class="body">
      <PanelRail
        side="left" :style="{ order: 0 }" :badge="needsRows.length || null" :settings-open="settingsOpen" :keys="railKeys"
        @choose="chooseView" @menu="openMenu" @move="move" @settings="settingsOpen ? (settingsOpen = false) : openSettings()"
      />

      <div v-for="view in VIEW_IDS" v-show="shown(view)" :key="view" class="view-host" :class="[panels.side[view], { floating: isFloating(view) }]" :style="hostStyle(view)" :data-host="view">
        <PullRequestsView v-if="view === 'pulls'" :ref="(el) => { pullsView = el as InstanceType<typeof PullRequestsView> | null; }" :snapshot="inbox" :selected="openKey" :checking="checking" :checked-text="checkedText" @open="openReview($event)" @refresh="refreshAll" @leave="leaveList() || dismissFloating()" @menu="openMenu" @move="move" />
        <ReviewView v-else-if="view === 'review'" :store="store" :opening="reopening !== null" :checking="checking" :row="displayedReviewRow" :viewer="viewer" :icon-theme="iconTheme" :typography="treeTypography" :jump-targets="treeJump.targetsByPath.value" @list="showList()" @refresh="refreshAll" @read="arriveReviewFile($event)" @open-note="goToNote" @menu="openMenu" @move="move" />
        <LocalView v-else :ref="(el) => { localViews[view as 'explorer' | 'changes'] = el as InstanceType<typeof LocalView> | null; }" :store="local" :mode="view" :icon-theme="iconTheme" :typography="treeTypography" @read="arriveLocalFile(view, $event)" @project="openProjects" @menu="openMenu" @move="move" />
        <Splitter class="edge" orientation="vertical" :model-value="panels.width[panels.side[view]] ?? defaultWidth()" :min="MIN_WIDTH" :max="maxWidth()" :inverted="panels.side[view] === 'right'" title="Drag to resize, double-click to reset" @update:model-value="setWidth(panels.side[view], $event)" @dblclick="setWidth(panels.side[view], null)" />
      </div>

      <section class="editor-area" aria-label="Editor">
        <SettingsPane v-if="settingsOpen" :store="editorSettings" :initial-category="settingsCategory" @connected="onConnected" @close="settingsOpen = false" />
        <template v-if="reading === 'review'">
          <ReviewEditor v-if="store.view" ref="editor" v-model:drawer-open="drawerOpen" :store="store" :editor-settings="editorSettings.settings.editor" :note-draft="noteDraft" :note-focus-request="noteFocusRequest" @add-note="openNote" @navigate="arriveReviewFile($event.path, $event.line, true)" />
          <EmptyEditor v-else :opening="reviewOpen || reopening !== null" />
          <FinishBar v-if="store.view" :done="store.progress().done" :total="store.progress().total" :notes-left="answersLeft" :finished="finished" :can-reopen="canReopen" :blocked="blocked" :working="working" :attention="attention" :next="nextRow && { title: nextRow.pr.title, where: nameOf(nextRow) }" @next="finish('next')" @list="finish('list')" @reopen="reopenFinished" />
        </template>
        <template v-else>
          <div class="local-strip">
            <span>Your copy of <strong>{{ shortRepo(local.targetRepoId ?? "") }}</strong>{{ local.localView?.worktree.branch ? `, ${local.localView.worktree.branch}` : "" }}</span>
            <button type="button" @click="backToReview()"><ArrowLeft :size="14" />{{ openKey ? `Back to ${nameOf(openKey)}` : "Close" }}<kbd>Esc</kbd></button>
          </div>
          <FullFilePane v-if="reading === 'explorer'" class="local-file" :file="local.localFile" :editor-settings="editorSettings.settings.editor" />
          <DiffPane v-else class="local-file" :store="local" :editor-settings="editorSettings.settings.editor" />
        </template>
        <div v-if="store.error || local.error" class="error-banner" role="alert">
          <span>{{ store.error || local.error }}</span>
          <button aria-label="Dismiss" title="Dismiss" @click="store.dismissError(); local.dismissError()"><X :size="14" /></button>
        </div>
      </section>

      <PanelRail v-if="right.length" side="right" :style="{ order: 4 }" :badge="needsRows.length || null" :keys="railKeys" @choose="chooseView" @menu="openMenu" @move="move" />

      <template v-if="drag.id">
        <div v-if="drag.side && drag.index === null" class="drop" :style="{ [drag.side]: drag.side === 'right' && !right.length ? '0' : `${RAIL_WIDTH}px`, width: `${panels.width[drag.side] ?? defaultWidth()}px` }" aria-hidden="true" />
        <div class="ghost" :style="{ left: `${drag.x + 12}px`, top: `${drag.y + 10}px` }" aria-hidden="true">{{ VIEW_LABEL[drag.id] }}</div>
      </template>
    </main>

    <StatusBar :store="store" :zoom-level="zoomLevel" :is-development="api.initialWindowState.isDevelopment" :worktree-label="api.initialWindowState.worktreeLabel" @change-zoom="changeZoom" @open-zoom-settings="openSettings('workbench')" @change-server="changeServer" />
    <ContextMenu v-if="menu" :key="`${menu.label}${menu.at.x}${menu.at.y}`" v-bind="menu" @close="menu = null" />
    <KeymapHelp v-if="helpOpen" @close="helpOpen = false" />
    <PullRequestPicker v-if="pickerOpen" :rows="rows" :current="openKey" :next="nextRow" :viewer="viewer" @choose="pickerOpen = false; openReview($event)" @close="pickerOpen = false" />
    <QuickFilePicker v-if="quickFileOpen && store.view" :files="store.view.files" :selected-path="store.selectedPath" :icon-theme="iconTheme" @select="selectQuickFile" @close="quickFileOpen = false" />
    <HoverName />
    <ServerChoiceDialog />
    <ConfirmDialog :open="repoPendingRemoval !== null" title="Remove repository?" :detail="`Remove ${repoPendingRemoval ?? ''} from Gander?`" confirm-label="Remove" @confirm="confirmRemoveRepo" @cancel="repoPendingRemoval = null" />
  </div>
</template>

<style scoped>
.app { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; height: 100%; }
.body { position: relative; display: flex; min-width: 0; min-height: 0; overflow: hidden; }
.view-host { position: relative; box-sizing: border-box; flex: none; min-width: 0; height: 100%; background: var(--panel-background); }
.view-host.left { border-right: 1px solid var(--workbench-border); }
.view-host.right { border-left: 1px solid var(--workbench-border); }
.view-host.floating { position: absolute; z-index: 20; top: 0; bottom: 0; box-shadow: 0 0 14px var(--workbench-shadow); }
.edge { position: absolute; top: 0; bottom: 0; }
.left > .edge { right: -3px; margin: 0; }
.right > .edge { left: -3px; margin: 0; }
.editor-area { order: 2; position: relative; flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--workbench-background); }
.editor-area > .settings-pane { position: absolute; inset: 0; z-index: 15; background: var(--workbench-background); }
.local-file { flex: 1; min-height: 0; }
.local-strip { height: 32px; flex: none; display: flex; align-items: center; justify-content: space-between; padding: 0 10px 0 14px; border-bottom: 1px solid var(--workbench-border); background: var(--secondary-panel-background); color: var(--muted-foreground); font-size: 12px; }
.local-strip strong { color: var(--workbench-foreground); font-weight: 600; }
.local-strip button { height: 24px; display: flex; align-items: center; gap: 6px; padding: 0 8px; border: 0; border-radius: 3px; background: none; color: var(--accent); font: inherit; cursor: pointer; }
.local-strip button:hover { background: var(--hover-background); }
.local-strip kbd { padding: 0 4px; border: 1px solid var(--workbench-border); border-radius: 3px; color: var(--faint-foreground); font: 10px/15px system-ui, sans-serif; }
.error-banner { position: absolute; z-index: 16; inset: auto 12px 50px auto; box-sizing: border-box; max-width: calc(100% - 24px); display: flex; align-items: start; gap: 10px; background: var(--panel-background); color: var(--danger); padding: 8px 14px; font-size: 12px; border: 1px solid var(--danger); border-radius: var(--radius-md); }
.error-banner span { max-height: 25vh; overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap; }
.error-banner button { flex: none; display: flex; border: 0; background: none; color: inherit; cursor: pointer; }
.drop { position: absolute; z-index: 30; top: 0; bottom: 0; background: color-mix(in srgb, var(--accent) 16%, transparent); border: 1px solid color-mix(in srgb, var(--accent) 55%, transparent); pointer-events: none; }
.ghost { position: fixed; z-index: 70; padding: 3px 9px; border-radius: 10px; background: var(--accent); color: var(--accent-foreground); font-size: 12px; pointer-events: none; white-space: nowrap; }
</style>
<style>
.dragging-view, .dragging-view * { cursor: grabbing !important; user-select: none !important; }
</style>
