<script setup lang="ts">
import { computed } from "vue";
import { Check, CircleX, Clock, FolderCheck, ListChevronsDownUp, ListChevronsUpDown, ListFilter, RefreshCw } from "@lucide/vue";
import type { Note } from "@gander/shared";
import type { InboxRow } from "../../../inbox.js";
import type { FileIconThemeId } from "../../../file-icon-themes.js";
import type { EffectiveTreeTypography } from "../../../settings.js";
import type { Store } from "../store.js";
import type { JumpTarget } from "../tree-jump.js";
import type { Side, ViewId } from "../panels.js";
import { ownerName, reasonFor } from "../pull-words.js";
import { basename } from "../paths.js";
import { allDirectoriesCollapsed, collapseFullyReviewedDirectories, hasFullyReviewedDirectories, remainingOnly, toggleAllDirectories } from "../tree-nav.js";
import FileTree from "./FileTree.vue";
import OverlayScroll from "./OverlayScroll.vue";
import PanelHead from "./PanelHead.vue";

/** The files of the pull request under review, at the full height of the side bar. */
const props = defineProps<{ store: Store; opening: boolean; checking: boolean; row: InboxRow | null; viewer: string | null; iconTheme: FileIconThemeId; typography: EffectiveTreeTypography; jumpTargets: ReadonlyMap<string, JumpTarget> }>();
const emit = defineEmits<{
  list: [];
  refresh: [];
  /** A file was chosen here, so the editor area shows the review. */
  read: [path: string];
  openNote: [note: Note];
  menu: [id: ViewId, at: { x: number; y: number }, keyboard: boolean];
  move: [id: ViewId, side: Side, index: number | null];
}>();
const files = computed(() => props.store.view?.files ?? []);
const folded = computed(() => allDirectoriesCollapsed(files.value));
const hasFolders = computed(() => files.value.some(file => file.path.includes("/")));
const handoff = computed(() => props.row?.reason === "Agent handed off" ? props.row.review?.handoffState.handoff ?? null : null);

// A note the author answered is one more thing to read, beside the files. Accepting it is the
// reviewer's own act: ticking the file it is on does not do it. Once accepted it stays here.
const answered = computed(() => (props.store.view?.notes ?? []).filter(note => note.state === "addressed" || (note.state === "resolved" && note.summary !== null)));
const accept = (note: Note): void => { void props.store.updateNote(note.id, { state: note.state === "resolved" ? "addressed" : "resolved" }); };
</script>

<template>
  <section class="review-view" aria-label="Review Files">
    <PanelHead id="review" @menu="(...a) => emit('menu', ...a)" @move="(...a) => emit('move', ...a)">
      <template v-if="store.view">
        <button type="button" class="head-action" aria-label="Fetch origin" title="Fetch origin (F5)" :disabled="checking || store.busy || store.openingPrNumber !== null" @click="emit('refresh')"><RefreshCw :size="15" :class="{ spin: checking }" /></button>
        <button type="button" class="head-action" :aria-pressed="remainingOnly" :aria-label="remainingOnly ? 'Show reviewed files' : 'Hide reviewed files'" :title="remainingOnly ? 'Show reviewed files' : 'Hide reviewed files'" @click="remainingOnly = !remainingOnly"><ListFilter :size="16" /></button>
        <button type="button" class="head-action" :disabled="!hasFullyReviewedDirectories(files)" aria-label="Fold finished folders" title="Fold finished folders" @click="collapseFullyReviewedDirectories(files)"><FolderCheck :size="16" /></button>
        <button type="button" class="head-action" :disabled="!hasFolders" :aria-label="folded ? 'Unfold all folders' : 'Fold all folders'" :title="folded ? 'Unfold all folders' : 'Fold all folders'" @click="toggleAllDirectories(files)"><component :is="folded ? ListChevronsUpDown : ListChevronsDownUp" :size="16" /></button>
      </template>
    </PanelHead>
    <template v-if="store.view || store.inboxPreview">
      <div v-if="row" class="about">
        <p v-if="row.needsYou" class="why">{{ reasonFor(row) }}</p>
        <p v-if="handoff?.message" class="message">{{ handoff.message }}</p>
        <p class="facts">
          <span>By {{ ownerName(row, viewer).replace("You", "you") }}</span>
          <span v-if="store.view?.closedAs">{{ store.view.closedAs === "merged" ? "Merged" : "Closed" }} <a v-if="store.currentRepoId" :href="`https://github.com/${store.currentRepoId}/pull/${store.view.pr.number}`" target="_blank" rel="noopener">GitHub</a></span>
          <span v-else-if="store.view?.pr.draft">Draft</span>
          <span v-if="row.checks === 'SUCCESS'"><Check :size="13" class="ok" />Checks passed</span>
          <span v-else-if="row.checks === 'PENDING'"><Clock :size="13" />Checks running</span>
          <span v-else-if="row.checks === 'FAILURE' || row.checks === 'ERROR'" class="bad"><CircleX :size="13" />Checks failed</span>
        </p>
      </div>
      <div v-if="answered.length" class="answers" role="group" aria-label="Answers to your notes">
        <div v-for="note in answered" :key="note.id" class="answer" :class="{ done: note.state === 'resolved' }">
          <span class="cb" :class="{ on: note.state === 'resolved' }" role="checkbox" tabindex="0" :aria-checked="note.state === 'resolved'" :aria-label="note.state === 'resolved' ? 'You accepted this answer' : 'Accept this answer'" :title="note.state === 'resolved' ? 'You accepted this answer' : 'Accept this answer'" @click="accept(note)" @keydown.enter.space.prevent.stop="accept(note)"><Check :size="12" :stroke-width="3" /></span>
          <button type="button" title="Go to its line" @click="emit('openNote', note)">
            <span class="ask">You: {{ note.text }}</span>
            <span class="reply">Answer: {{ note.summary ?? "Done" }}</span>
            <span v-if="note.path" class="where">{{ basename(note.path) }}{{ note.line ? ` line ${note.line}` : "" }}</span>
          </button>
        </div>
      </div>
      <div v-if="store.view && !(remainingOnly && files.every(file => file.checked))" class="scroll-host"><FileTree :store="store" :icon-theme="iconTheme" :typography="typography" :jump-targets="jumpTargets" @select="emit('read', $event)" /><OverlayScroll /></div>
      <p v-else-if="store.view" class="note">Every file is reviewed.</p>
    </template>
    <div v-else-if="!opening" class="welcome">
      <p>No pull request is open.</p>
      <button type="button" @click="emit('list')">Choose a Pull Request</button>
    </div>
  </section>
</template>

<style scoped>
.review-view { height: 100%; display: flex; flex-direction: column; }
.about { flex: none; padding: 0 16px 10px; border-bottom: 1px solid var(--workbench-border); font-size: 12px; line-height: 17px; }
.about p { margin: 0; overflow-wrap: anywhere; }
.why { color: var(--accent); font-weight: 500; }
.message { color: var(--workbench-foreground); }
.facts { display: flex; flex-wrap: wrap; gap: 0 12px; color: var(--muted-foreground); }
.facts span { display: inline-flex; align-items: center; gap: 4px; }
.facts a { color: var(--accent); }
.ok { color: var(--success); } .bad { color: var(--danger); }
.answers { flex: none; padding: 6px 0; border-bottom: 1px solid var(--workbench-border); }
.answer { display: flex; align-items: flex-start; gap: 8px; padding: 3px 14px 3px 24px; }
.answer:hover { background: var(--hover-background); }
.answer button { flex: 1; min-width: 0; padding: 0; display: flex; flex-direction: column; border: 0; background: none; color: inherit; font: inherit; line-height: 18px; text-align: left; cursor: pointer; }
.answer button:focus-visible, .cb:focus-visible { outline: 1px solid var(--accent); outline-offset: 1px; }
.where { font-size: 12px; line-height: 16px; color: var(--faint-foreground); }
.ask { color: var(--muted-foreground); }
.answer.done .ask, .answer.done .reply { color: var(--faint-foreground); }
.cb { width: 15px; height: 15px; flex: none; margin-top: 2px; border: 1.5px solid var(--faint-foreground); border-radius: var(--radius-sm); display: grid; place-items: center; color: transparent; cursor: pointer; }
.cb.on { border-color: var(--success); color: var(--success); }
.scroll-host { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.review-view :deep(.tree.root) { flex: 1; min-height: 0; overflow: auto; padding: 4px 0 8px; scrollbar-width: none; }
.note { margin: 0; padding: 14px 16px; color: var(--muted-foreground); font-size: 12px; }
.welcome { padding: 8px 20px; }
.welcome p { margin: 0 0 12px; }
.welcome button { width: 100%; height: 28px; border: 0; border-radius: 3px; background: var(--accent); color: var(--accent-foreground); font: inherit; cursor: pointer; }
.welcome button:focus-visible { outline: 1px solid var(--accent); outline-offset: 2px; }
</style>
