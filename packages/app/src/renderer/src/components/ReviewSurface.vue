<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { MessageSquare, Plus } from "@lucide/vue";
import type { PrOwner } from "@gander/shared";
import type { InboxRow } from "../../../inbox.js";
import type { Store } from "../store.js";
import type { EditorSettings } from "../../../settings.js";
import type { NoteDraft, NoteTarget } from "../selection.js";
import { notesDock, notesHeight, notesWidth } from "../layout.js";
import { RefreshCw } from "@lucide/vue";
import DiffPane from "./DiffPane.vue";
import EmptyState from "./EmptyState.vue";
import NotesDrawer from "./NotesDrawer.vue";
import Splitter from "./Splitter.vue";
import StackPosition from "./StackPosition.vue";

const props = defineProps<{
  store: Store;
  inboxRow?: InboxRow;
  inboxEmpty?: boolean;
  editorSettings: EditorSettings;
  repoName: string;
  drawerOpen: boolean;
  noteDraft: NoteDraft | null;
  noteFocusRequest: number;
}>();
const emit = defineEmits<{
  chooseRepo: [];
  addNote: [target?: NoteTarget];
  "update:drawerOpen": [open: boolean];
}>();

const diffPane = ref<InstanceType<typeof DiffPane> | null>(null);
const displayPr = computed(() => props.store.inboxPreview?.pr ?? props.store.view?.pr ?? null);
const owner = ref<PrOwner | null>(null);
const reviewIdentity = computed(() => `${props.store.currentRepoId ?? ""}#${displayPr.value?.number ?? ""}`);
watch([reviewIdentity, () => props.inboxRow?.pr.owner], ([identity, rowOwner], previous) => {
  if (identity !== previous?.[0]) owner.value = rowOwner ?? displayPr.value?.owner ?? null;
  else if (!owner.value && rowOwner) owner.value = rowOwner;
}, { immediate: true });
const noteCount = computed(() => props.store.view?.notes.length ?? 0);
const notesSize = computed({
  get: () => (notesDock.value === "right" ? notesWidth.value : notesHeight.value),
  set: (value: number) => {
    if (notesDock.value === "right") notesWidth.value = value;
    else notesHeight.value = value;
  },
});

// The keymap reaches the diff through the surface that owns it: which diff is on screen
// is this component's answer, not the window's.
defineExpose({
  goToChange(target: "next" | "previous"): void { diffPane.value?.goToChange(target); },
  showDelta(): void { diffPane.value?.showDelta(); },
});
</script>

<template>
  <header v-if="displayPr && store.currentRepoId === store.targetRepoId" class="context-toolbar review-context">
    <div class="context-title">
      <div class="context-top"><span>{{ repoName }} #{{ displayPr.number }}</span><span v-if="displayPr.stack"><StackPosition :position="displayPr.stack.position" :size="displayPr.stack.size" /></span></div>
      <button class="review-title" popovertarget="full-pr-title" :title="displayPr.title">{{ displayPr.title }}</button>
      <div id="full-pr-title" popover="auto" class="full-pr-title">{{ displayPr.title }}</div>
      <div class="review-meta">
        <span v-if="owner" class="review-owner">{{ owner.name }}</span>
        <span v-if="store.view?.closedAs" role="status">{{ store.view?.closedAs === "merged" ? "Merged" : "Closed" }}</span>
        <span v-else-if="inboxRow" :title="[inboxRow.review?.handoffState.handoff?.by, inboxRow.review?.handoffState.handoff?.at, inboxRow.review?.handoffState.handoff?.message].filter(Boolean).join(' · ')">{{ inboxRow.reason }}</span>
        <span v-if="inboxRow?.checks === 'FAILURE' || inboxRow?.checks === 'ERROR'" class="failed">Checks failed</span>
        <span v-else-if="inboxRow?.checks === 'PENDING'">Checks running</span>
        <span v-else-if="inboxRow?.checks === 'SUCCESS'">Checks passed</span>
        <span v-if="store.view" class="progress">{{ store.progress().done }}/{{ store.progress().total }} reviewed</span>
        <a v-if="store.currentRepoId" class="pr-link" :href="`https://github.com/${store.currentRepoId}/pull/${displayPr.number}`" target="_blank" rel="noopener">GitHub</a>
      </div>
    </div>
    <div class="review-actions">
      <button :disabled="!store.view || store.openingPrNumber !== null || store.view?.serviceStateFresh === false || store.view?.diffOutdated" aria-label="Add note (N)" title="Add note (N)" @click="emit('addNote')"><Plus :size="14" /> Note</button>
      <button :disabled="!store.view || store.openingPrNumber !== null" aria-label="Notes" :title="`Notes (${noteCount})`" @click="emit('update:drawerOpen', !drawerOpen)"><MessageSquare :size="15" /> Notes <span v-if="noteCount">{{ noteCount }}</span></button>
      <button :disabled="store.busy" aria-label="Fetch origin" title="Fetch origin" @click="store.fetchNow()"><RefreshCw :size="14" :class="{spin: store.busy}" /></button>

    </div>
  </header>
  <section class="work-surface">
    <p v-if="(store.busy || store.openingPrNumber !== null) && !store.view" class="empty"><span class="spinner spin" />Opening pull request…</p>
    <EmptyState v-else-if="store.inboxPreview && !store.view" title="Pull request unavailable" detail="Select it again to retry." />
    <EmptyState v-else-if="inboxEmpty && store.repos.length" title="No review open" detail="Choose a pull request from the list." />
    <EmptyState
      v-else-if="!store.targetRepoId"
      title="Open a repository from disk"
      detail="Pull requests belong to the repository you choose as your target."
    >
      <button type="button" @click="emit('chooseRepo')">Open repository folder…</button>
    </EmptyState>
    <EmptyState
      v-else-if="!store.view || store.currentRepoId !== store.targetRepoId"
      title="Select a pull request"
      detail="Choose a pull request or stack from the sidebar to begin reviewing."
    />
    <EmptyState v-else-if="store.view.closedAs && !store.view.files.length" :title="store.view.closedAs === 'merged' ? 'Merged pull request' : 'Closed pull request'" detail="No saved diff is available in this session." />
    <div v-else class="review-body">
      <div class="workspace" :class="notesDock">
      <DiffPane ref="diffPane" :store="store" :editor-settings="editorSettings" class="diff" @add-note="emit('addNote', $event)" />
      <template v-if="drawerOpen">
        <Splitter v-model="notesSize" :orientation="notesDock === 'right' ? 'vertical' : 'horizontal'" :min="notesDock === 'right' ? 220 : 120" :max="700" inverted />
        <NotesDrawer
          :store="store"
          class="drawer"
          :dock="notesDock"
          :note-draft="noteDraft"
          :note-focus-request="noteFocusRequest"
          :style="notesDock === 'right' ? { width: `${notesWidth}px` } : { height: `${notesHeight}px` }"
          @dock="notesDock = $event"
          @close="emit('update:drawerOpen', false)"
          @add-note="emit('addNote')"
        />
      </template>
      </div>
      <slot name="files" />
    </div>
  </section>
</template>

<style scoped src="../styles/work-surface.css"></style>

<style scoped>
.review-context { height: 94px; flex: none; display: flex; position: relative; padding: 9px 10px; border-bottom: 1px solid var(--workbench-border); background: var(--panel-background); gap: 8px; }
.context-title { display: flex; flex: 1; flex-direction: column; min-width: 0; gap: 5px; }
.context-top { padding-right: 210px; display: flex; align-items: center; color: var(--muted-foreground); font: 12px var(--mono); gap: 6px; }
.review-title { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; width: 100%; height: 36px; flex: 0 0 36px; text-align: left; border: 0; background: transparent; color: var(--workbench-foreground); font: 600 14px/18px var(--sans, system-ui); overflow: hidden; overflow-wrap: anywhere; padding: 0; cursor: pointer; }
.full-pr-title { max-width: min(720px, 85vw); padding: 18px; background: var(--panel-background); color: var(--workbench-foreground); border: 1px solid var(--workbench-border); border-radius: var(--radius-md); font-size: 16px; line-height: 1.5; overflow-wrap: anywhere; }
.review-meta { height: 15px; flex: none; margin-top: auto; display: flex; align-items: center; gap: 8px; color: var(--muted-foreground); font-size: 11px; }
.pr-link { color: var(--accent); }
.failed { color: var(--danger); }
.review-actions { position: absolute; top: 9px; right: 10px; flex: none; display: flex; align-items: flex-start; gap: 5px; }
.review-actions button { display: flex; align-items: center; gap: 4px; padding: 4px 6px; color: var(--muted-foreground); background: var(--elevated-background); border: 1px solid var(--workbench-border); border-radius: var(--radius-sm); font: inherit; cursor: pointer; }
.review-actions button:disabled { opacity: .5; }
.progress { margin-left: auto; color: var(--muted-foreground); font-size: 10px; }
.review-body { flex: 1; min-width: 0; min-height: 0; display: flex; }
.workspace { flex: 1; display: flex; min-width: 0; min-height: 0; }
.workspace.right { flex-direction: row; }
.workspace.bottom { flex-direction: column; }
.drawer { flex: none; }
.workspace.bottom .drawer { border-left: none; border-top: 1px solid var(--workbench-border); }
</style>
