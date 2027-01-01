<script setup lang="ts">
import { computed, ref } from "vue";
import { MessageSquare, Plus } from "@lucide/vue";
import type { EditorSettings } from "../../../settings.js";
import type { Store } from "../store.js";
import type { NoteDraft, NoteTarget } from "../selection.js";
import { notesDock, notesHeight, notesWidth } from "../layout.js";
import DiffPane from "./DiffPane.vue";
import NotesDrawer from "./NotesDrawer.vue";
import Splitter from "./Splitter.vue";

/** The file under review, with its notes beside or below it. */
const props = defineProps<{ store: Store; editorSettings: EditorSettings; drawerOpen: boolean; noteDraft: NoteDraft | null; noteFocusRequest: number }>();
const emit = defineEmits<{ addNote: [target?: NoteTarget]; "update:drawerOpen": [open: boolean]; navigate: [target: NoteTarget] }>();
const diffPane = ref<InstanceType<typeof DiffPane> | null>(null);
const count = computed(() => props.store.view?.notes.length ?? 0);
const size = computed({
  get: () => notesDock.value === "right" ? notesWidth.value : notesHeight.value,
  set: (value: number) => { if (notesDock.value === "right") notesWidth.value = value; else notesHeight.value = value; },
});
defineExpose({
  goToChange(target: "next" | "previous"): void { diffPane.value?.goToChange(target); },
  showDelta(): void { diffPane.value?.showDelta(); },
});
</script>

<template>
  <div class="review-editor" :class="notesDock">
    <div v-if="store.view && !store.view.files.length" class="empty">
      <div v-if="store.view.closedAs"><p>{{ store.view.closedAs === "merged" ? "Merged pull request" : "Closed pull request" }}</p><span>No saved diff is available in this session.</span></div>
      <p v-else>No changed files</p>
    </div>
    <DiffPane v-else ref="diffPane" :store="store" :editor-settings="editorSettings" class="diff" @add-note="emit('addNote', $event)">
      <template #actions>
        <span class="notes">
          <button type="button" aria-label="Add note (N)" title="Add a note (N)" :disabled="store.openingPrNumber !== null || store.view?.serviceStateFresh === false || store.view?.diffOutdated || store.writingReview" @click="emit('addNote')"><Plus :size="14" />Note</button>
          <button type="button" :aria-pressed="drawerOpen" aria-label="Notes" title="Show or hide the notes (Shift+N)" @click="emit('update:drawerOpen', !drawerOpen)"><MessageSquare :size="14" />{{ count }}</button>
        </span>
      </template>
    </DiffPane>
    <template v-if="drawerOpen">
      <Splitter v-model="size" :orientation="notesDock === 'right' ? 'vertical' : 'horizontal'" :min="notesDock === 'right' ? 220 : 120" :max="700" inverted />
      <NotesDrawer
        class="drawer" :store="store" :dock="notesDock" :note-draft="noteDraft" :note-focus-request="noteFocusRequest"
        :style="notesDock === 'right' ? { width: `${notesWidth}px` } : { height: `${notesHeight}px` }"
        @dock="notesDock = $event" @close="emit('update:drawerOpen', false)" @add-note="emit('addNote')"
        @navigate="emit('navigate', $event)"
      />
    </template>
  </div>
</template>

<style scoped>
.review-editor { flex: 1; min-width: 0; min-height: 0; display: flex; }
.review-editor.bottom { flex-direction: column; }
.diff { flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.empty { flex: 1; display: grid; place-items: center; color: var(--muted-foreground); text-align: center; }
.empty span { display: block; margin-top: 8px; color: var(--faint-foreground); }
.drawer { flex: none; }
.bottom .drawer { border-left: 0; border-top: 1px solid var(--workbench-border); }
.notes { display: flex; gap: 2px; flex: none; }
.notes button { height: 24px; display: flex; align-items: center; gap: 4px; padding: 0 7px; border: 0; border-radius: var(--radius-sm); background: none; color: var(--muted-foreground); font: inherit; font-size: 12px; cursor: pointer; font-variant-numeric: tabular-nums; }
.notes button:hover, .notes button[aria-pressed="true"] { background: color-mix(in srgb, var(--workbench-foreground) 9%, transparent); color: var(--workbench-foreground); }
.notes button:focus-visible { outline: 1px solid var(--accent); }
</style>
