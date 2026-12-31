<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { RefreshCw } from "@lucide/vue";
import type { FileIconThemeId } from "../../../file-icon-themes.js";
import type { EffectiveTreeTypography } from "../../../settings.js";
import type { PrListItem } from "@gander/shared";
import type { Store } from "../store.js";
import FileTree from "./FileTree.vue";
import ReviewFilesToolbar from "./ReviewFilesToolbar.vue";
import ReviewingList from "./ReviewingList.vue";
import type { JumpTarget } from "../tree-jump.js";
import {
  allDirectoriesCollapsed,
  collapseFullyReviewedDirectories,
  hasFullyReviewedDirectories,
  remainingOnly,
  reviewTreeFiles,
  toggleAllDirectories,
} from "../tree-nav.js";

const props = defineProps<{
  store: Store;
  filesOnly?: boolean;
  iconTheme: FileIconThemeId;
  typography: EffectiveTreeTypography;
  jumpTargets?: ReadonlyMap<string, JumpTarget>;
}>();
defineEmits<{ selectPr: [prNumber: number]; scroll: [] }>();

const reloading = ref(false);
const pointerInside = ref(false);
const rowsUnderPointer = shallowRef<PrListItem[] | null>(null);
const displayedPrs = computed(() => {
  if (rowsUnderPointer.value === null) return props.store.prs;
  const latestByNumber = new Map(props.store.prs.map((pr) => [pr.number, pr]));
  return rowsUnderPointer.value.map((pr) => {
    const latest = latestByNumber.get(pr.number);
    return latest ? { ...pr, reviewProgress: latest.reviewProgress } : pr;
  });
});

// Focus refreshes can finish between pointer down and up. Keep the same rows
// under the pointer until it leaves the sidebar, since changing the list's
// height also moves the file checkboxes below it.
function holdRows(): void {
  pointerInside.value = true;
  rowsUnderPointer.value = props.store.prs.length ? props.store.prs : null;
}
function releaseRows(): void {
  pointerInside.value = false;
  rowsUnderPointer.value = null;
}
watch(() => props.store.prsSourceGeneration, () => { rowsUnderPointer.value = null; });
watch(() => props.store.prs, (prs) => {
  if (pointerInside.value && rowsUnderPointer.value === null && prs.length) rowsUnderPointer.value = prs;
});
const remainingCount = computed(() => props.store.view?.files.filter((file) => !file.checked).length ?? 0);
const totalFileCount = computed(() => props.store.view?.files.length ?? 0);
const reviewedCount = computed(() => totalFileCount.value - remainingCount.value);
const reviewProgressDescription = computed(() =>
  `${reviewedCount.value} of ${totalFileCount.value} ${totalFileCount.value === 1 ? "file" : "files"} reviewed`);
const hasDirectories = computed(() => reviewTreeFiles(props.store.view?.files ?? []).some((file) => file.path.includes("/")));
const hasReviewedDirectories = computed(() => hasFullyReviewedDirectories(props.store.view?.files ?? []));
const foldersCollapsed = computed(() => allDirectoriesCollapsed(props.store.view?.files ?? []));

async function reload(): Promise<void> {
  reloading.value = true;
  try {
    await props.store.refreshPrs();
    rowsUnderPointer.value = pointerInside.value && props.store.prs.length ? props.store.prs : null;
  } finally {
    reloading.value = false;
  }
}
</script>

<template>
  <aside class="pull-sidebar" :class="{ 'has-review': store.view && store.currentRepoId === store.targetRepoId }" :aria-label="filesOnly ? 'Changed files' : 'Pull Requests'" @pointerenter="holdRows" @pointerleave="releaseRows">
    <section v-if="!filesOnly" class="pull-section">
      <header>
        <h1>Pull Requests</h1>
        <span>{{ store.prs.length }}</span>
        <button
          type="button"
          class="reload"
          :disabled="reloading || store.targetRepoId === null"
          aria-label="Refresh pull requests"
          title="Refresh pull requests"
          @click="reload"
        ><RefreshCw :size="13" :class="{ spin: reloading }" /></button>
        <span
          v-if="displayedPrs.length && store.prsError"
          class="list-error"
          role="status"
          :title="`Could not list pull requests. ${store.prsError}`"
        >Could not list pull requests. {{ store.prsError }}</span>
      </header>
      <ReviewingList
        v-if="displayedPrs.length"
        :prs="displayedPrs"
        :selected-pr-number="store.selectedPrNumber"
        @select="$emit('selectPr', $event)"
      />
      <p v-else-if="store.prsError" class="empty failed" role="status">
        Could not list pull requests. {{ store.prsError }}
      </p>
      <p v-else-if="store.prsLoading" class="empty" role="status">Loading pull requests…</p>
      <p v-else class="empty">No open pull requests.</p>
    </section>
    <section v-if="store.view && store.currentRepoId === store.targetRepoId" class="files-section">
      <header>
        <h2><span class="review-title-prefix">Review </span>Files</h2>
        <span
          class="review-progress"
          :title="reviewProgressDescription"
          :aria-label="reviewProgressDescription"
        ><span>{{ reviewedCount }}/{{ totalFileCount }}</span><span class="review-progress-label"> reviewed</span></span>
        <ReviewFilesToolbar
          :remaining-only="remainingOnly"
          :has-directories="hasDirectories"
          :has-fully-reviewed-directories="hasReviewedDirectories"
          :all-directories-collapsed="foldersCollapsed"
          @collapse-reviewed="collapseFullyReviewedDirectories(store.view.files)"
          @toggle-all="toggleAllDirectories(store.view.files)"
          @toggle-remaining="remainingOnly = !remainingOnly"
        />
      </header>
      <FileTree
        v-if="!remainingOnly || remainingCount > 0"
        :store="store"
        :icon-theme="iconTheme"
        :typography="typography"
        :jump-targets="jumpTargets"
        @scroll.passive="$emit('scroll')"
      />
      <p v-else class="remaining-empty">All files reviewed.</p>
    </section>
  </aside>
</template>

<style scoped>
.pull-sidebar { height: 100%; min-height: 0; display: flex; flex-direction: column; background: var(--panel-background); }
.pull-section { flex: 1; min-height: 100px; overflow: auto; }
.has-review .pull-section { flex: 0 1 auto; max-height: 48%; border-bottom: 1px solid var(--workbench-border); }
.files-section { container: review-files / inline-size; flex: 1; min-height: 120px; display: flex; flex-direction: column; }
header { position: sticky; inset-block-start: 0; z-index: 1; height: 35px; box-sizing: border-box; display: flex; align-items: center; gap: 8px; padding-inline: 12px; background: var(--panel-background); border-bottom: 1px solid var(--workbench-border); }
h1, h2 { flex: none; margin: 0; color: var(--muted-foreground); font-size: 10px; font-weight: 700; letter-spacing: .55px; text-transform: uppercase; white-space: nowrap; }
.review-progress { margin-left: auto; color: var(--faint-foreground); font: 10px var(--mono); white-space: nowrap; }
.reload { display: flex; padding: 2px; border: 0; border-radius: var(--radius-sm); background: none; color: var(--faint-foreground); cursor: pointer; }
.reload:hover:not(:disabled) { color: var(--workbench-foreground); background: var(--elevated-background); }
.reload:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.reload:disabled { opacity: .5; cursor: default; }
.empty { margin: 0; padding: 12px; color: var(--faint-foreground); font-size: 11px; }
.empty.failed { color: var(--danger); }
.list-error { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--danger); font-size: 11px; }
.remaining-empty { margin: 0; padding: 16px 12px; color: var(--muted-foreground); font-size: 11px; text-align: center; }
.files-section :deep(.tree.root) { flex: 1; min-height: 0; overflow: auto; scrollbar-gutter: stable; }
.pull-sidebar :deep(.reviewing-list) { padding: 5px 0 8px; }
@container review-files (max-width: 250px) { .review-title-prefix { display: none; } }
@container review-files (max-width: 205px) { .review-progress-label { display: none; } }
</style>
