<script setup lang="ts">
import { computed, ref } from "vue";
import { ChevronDown, FolderGit2, RefreshCw } from "@lucide/vue";
import type { FileIconThemeId } from "../../../file-icon-themes.js";
import type { EffectiveTreeTypography } from "../../../settings.js";
import type { Store } from "../store.js";
import type { Side, ViewId } from "../panels.js";
import { shortRepo } from "../pull-words.js";
import FileTree from "./FileTree.vue";
import LocalFileTree from "./LocalFileTree.vue";
import OverlayScroll from "./OverlayScroll.vue";
import PanelHead from "./PanelHead.vue";

/** A checkout on this machine: every file in it, or only what differs from the main branch. */
const props = defineProps<{ store: Store; mode: "explorer" | "changes"; iconTheme: FileIconThemeId; typography: EffectiveTreeTypography }>();
const emit = defineEmits<{
  read: [];
  project: [at: { x: number; y: number }, keyboard: boolean];
  menu: [id: ViewId, at: { x: number; y: number }, keyboard: boolean];
  move: [id: ViewId, side: Side, index: number | null];
}>();
const root = ref<HTMLElement | null>(null);
const changed = computed(() => props.store.localView?.files.length ?? 0);
const branch = computed(() => props.store.localView?.worktree.branch ?? "");
/** Reading a file here puts it in the editor area; opening a folder does not. */
function onUse(event: Event): void {
  const row = (event.target as HTMLElement).closest(".tnode");
  if (!row || row.classList.contains("isdir")) return;
  if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return;
  props.store.localSurface = props.mode;
  emit("read");
}
/** Arrows move through the rows and fold them, as in any file tree. */
function onArrows(event: KeyboardEvent): void {
  const row = (event.target as HTMLElement).closest<HTMLElement>(".tnode");
  if (!row || event.ctrlKey || event.metaKey || event.altKey) return;
  const all = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>(".tnode")];
  const folder = row.classList.contains("isdir"), open = row.getAttribute("aria-expanded") === "true";
  if (event.key === "ArrowDown") all[all.indexOf(row) + 1]?.focus();
  else if (event.key === "ArrowUp") all[all.indexOf(row) - 1]?.focus();
  else if (event.key === "ArrowRight" && folder) { if (!open) row.click(); }
  else if (event.key === "ArrowLeft" && folder) { if (open) row.click(); }
  else return;
  event.preventDefault();
}
defineExpose({ focus(): void { root.value?.querySelector<HTMLElement>(".tnode.sel, .tnode")?.focus(); } });
function openProjects(event: MouseEvent): void {
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
  emit("project", { x: box.left, y: box.bottom + 2 }, event.detail === 0);
}
</script>

<template>
  <section class="local-view" role="complementary" :aria-label="mode === 'explorer' ? 'Explorer' : 'Current Diff'">
    <PanelHead :id="mode" :detail="mode === 'changes' && store.localView ? `${changed} changed` : undefined" @menu="(...a) => emit('menu', ...a)" @move="(...a) => emit('move', ...a)">
      <button type="button" class="head-action" aria-label="Refresh local changes" title="Refresh local changes" :disabled="!store.localView || store.busy" @click="store.fetchNow()"><RefreshCw :size="15" /></button>
    </PanelHead>
    <button type="button" class="project" aria-haspopup="menu" title="Show another project" @click="openProjects"><FolderGit2 :size="14" /><strong>{{ store.targetRepoId ? shortRepo(store.targetRepoId) : 'Open Repository…' }}</strong><span>{{ branch }}</span><ChevronDown :size="13" /></button>
    <div ref="root" class="files" data-own-keys @keydown="onArrows" @click.capture="onUse" @keydown.capture="onUse">
      <p v-if="!store.localView && store.targetRepoId && !store.busy" class="note">{{ store.targetWorktreePath ? "This checkout is no longer available." : "No checkout is available." }} Choose another checkout from Projects.</p>
      <template v-else-if="mode === 'explorer'"><LocalFileTree :store="store" :entries="store.localFiles" :icon-theme="iconTheme" :typography="typography" /><OverlayScroll /></template>
      <template v-else-if="changed"><FileTree :store="store" :files="store.localView?.files ?? []" :icon-theme="iconTheme" :typography="typography" /><OverlayScroll /></template>
      <p v-else-if="store.localView" class="note">Nothing differs from {{ store.localView.defaultBranch ?? "the main branch" }}.</p>
    </div>
  </section>
</template>

<style scoped>
.local-view { height: 100%; display: flex; flex-direction: column; }
.project { flex: none; height: 24px; display: flex; align-items: center; gap: 6px; padding: 0 12px 0 16px; border: 0; background: none; color: var(--muted-foreground); font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.project:hover { background: var(--hover-background); }
.project:focus-visible { outline: 1px solid var(--accent); outline-offset: -1px; }
.project strong { color: var(--workbench-foreground); font-weight: 600; }
.project span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.files { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.files :deep(.tree.root), .files :deep(.local-tree.root) { flex: 1; min-height: 0; overflow: auto; padding: 4px 0 8px; scrollbar-width: none; }
/* Nothing is ticked here, so no room is kept for a tick box. */
.files :deep(.review-slot) { display: none; }
.note { margin: 0; padding: 14px 16px; color: var(--muted-foreground); font-size: 12px; }
</style>
