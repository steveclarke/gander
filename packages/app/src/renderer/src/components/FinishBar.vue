<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Check } from "@lucide/vue";

/**
 * How far this review has got, and what comes after it. Quiet while files remain; when the
 * last one is ticked it names the next pull request.
 */
const props = defineProps<{ done: number; total: number; notesLeft: number; finished: { ago: string; at: string } | null; canReopen: boolean; blocked: string; next: { title: string; where: string } | null; working: boolean; attention: number }>();
defineEmits<{ next: []; list: []; reopen: [] }>();
const noticed = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
// Pressing F too early is answered here, where the reason is.
watch(() => props.attention, () => { noticed.value = true; clearTimeout(timer); timer = setTimeout(() => { noticed.value = false; }, 2200); });
const complete = computed(() => props.done === props.total && props.notesLeft === 0);
const count = computed(() => complete.value ? (props.finished ? `You finished this review ${props.finished.ago}` : props.total === 1 ? "The one file is reviewed" : props.total === 2 ? "Both files reviewed" : `All ${props.total} files reviewed`)
  : `${props.done} of ${props.total} file${props.total === 1 ? "" : "s"} reviewed${props.done === props.total ? `, ${props.notesLeft} answer${props.notesLeft === 1 ? "" : "s"} to accept` : ""}`);
</script>

<template>
  <div class="finish-bar" :class="{ complete }" role="group" aria-label="Review progress">
    <span class="said">
      <span class="count" role="status" :title="complete && finished ? finished.at : undefined"><Check v-if="complete" :size="15" :stroke-width="2.5" />{{ count }}</span>
      <span v-if="complete && !finished" class="only">Finishing is only for you. It sends nothing to GitHub.</span>
    </span>
    <button v-if="complete && finished && canReopen" type="button" title="Take the finish back. Your ticks and notes stay as they are." :disabled="working" @click="$emit('reopen')">Reopen</button>
    <template v-if="!complete"><span class="track" aria-hidden="true"><span :style="{ width: `${total ? done / total * 100 : 0}%` }" /></span><span class="fill" /><span class="hint" :class="{ noticed }">{{ done === total ? `Accept the answer${notesLeft === 1 ? "" : "s"} to finish` : "Mark every file reviewed to finish" }}</span></template>
    <template v-else>
      <span v-if="next" class="next"><span class="label">Next:</span> <strong :title="next.title">{{ next.title }}</strong> <span class="where">{{ next.where }}</span></span>
      <span v-else class="next"><span class="label">Nothing else needs you.</span></span>
      <span v-if="blocked" class="hint">{{ blocked }}</span>
      <button v-if="next" type="button" class="primary" aria-keyshortcuts="F" :disabled="!!blocked || working" @click="$emit('next')">{{ finished ? "Open Next" : "Finish and Open Next" }}<kbd aria-hidden="true">F</kbd></button>
      <button type="button" :class="{ primary: !next }" :aria-keyshortcuts="next ? 'L' : 'F'" :disabled="!!blocked || working" @click="$emit('list')">{{ finished ? "Back to List" : "Finish, Back to List" }}<kbd aria-hidden="true">{{ next ? "L" : "F" }}</kbd></button>
    </template>
  </div>
</template>

<style scoped>
.finish-bar { height: 38px; flex: none; display: flex; align-items: center; gap: 12px; padding: 0 10px 0 14px; border-top: 1px solid var(--workbench-border); background: var(--panel-background); color: var(--muted-foreground); font-size: 12px; white-space: nowrap; }
.finish-bar.complete { background: var(--success-background); color: var(--workbench-foreground); }
.count { flex: none; display: flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums; }
.complete .count { font-weight: 600; color: var(--success); }
.track { width: 120px; height: 4px; flex: none; border-radius: 2px; background: var(--badge-background); overflow: hidden; }
.track span { display: block; height: 100%; background: var(--success); }
.fill { flex: 1; }
.hint { color: var(--faint-foreground); }
.hint.noticed { color: var(--accent); font-weight: 600; }
.next { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; text-align: right; }
.next strong { font-weight: 600; }
.label, .where { color: var(--muted-foreground); }
button { flex: none; height: 26px; display: flex; align-items: center; gap: 8px; padding: 0 8px 0 11px; border: 1px solid var(--workbench-border); border-radius: 3px; background: var(--elevated-background); color: var(--workbench-foreground); font: inherit; cursor: pointer; }
button:hover:not(:disabled) { background: var(--hover-background); }
button.primary { border-color: var(--accent); background: var(--accent); color: var(--accent-foreground); }
button.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 88%, black); }
button:not(:has(kbd)) { padding: 0 11px; }
.said { flex: none; display: flex; flex-direction: column; line-height: 15px; }
.only { font-size: 11px; line-height: 14px; color: var(--muted-foreground); }
button:disabled { opacity: .5; cursor: default; }
button:focus-visible { outline: 1px solid var(--accent); outline-offset: 1px; }
kbd { font: 600 10px/15px system-ui, sans-serif; min-width: 16px; text-align: center; border: 1px solid color-mix(in srgb, currentColor 45%, transparent); border-radius: 3px; padding: 0 3px; }
</style>
