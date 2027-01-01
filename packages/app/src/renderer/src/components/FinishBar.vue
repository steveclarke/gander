<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Check } from "@lucide/vue";

/**
 * Review progress and the explicit Finish action.
 */
const props = defineProps<{ done: number; total: number; notesLeft: number; finished: { ago: string; at: string } | null; canReopen: boolean; blocked: string; working: boolean; attention: number }>();
defineEmits<{ finish: []; reopen: [] }>();
const noticed = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
// Pressing F too early is answered here, where the reason is.
watch(() => props.attention, () => { noticed.value = true; clearTimeout(timer); timer = setTimeout(() => { noticed.value = false; }, 2200); });
const complete = computed(() => props.done === props.total && props.notesLeft === 0);
const count = computed(() => props.finished ? "Review finished" : `${props.done}/${props.total} files reviewed`);
</script>

<template>
  <div class="finish-bar" :class="{ complete }" role="group" aria-label="Review progress">
    <span class="count" :class="{ noticed }" role="status" :title="finished?.at"><Check v-if="finished" :size="15" :stroke-width="2.5" />{{ count }}</span>
    <button v-if="complete && finished && canReopen" type="button" title="Reopen review" :disabled="working" @click="$emit('reopen')">Reopen</button>
    <template v-if="!complete"><span class="track" aria-hidden="true"><span :style="{ width: `${total ? done / total * 100 : 0}%` }" /></span><span class="fill" /><span v-if="notesLeft" class="hint">{{ notesLeft }} answered {{ notesLeft === 1 ? "note" : "notes" }}</span></template>
    <template v-else>
      <span class="fill" />
      <span v-if="blocked" class="hint">{{ blocked }}</span>
      <button type="button" class="primary" aria-keyshortcuts="F" :disabled="!!blocked || working" @click="$emit('finish')">{{ finished ? "Back to List" : "Finish" }}<kbd aria-hidden="true">F</kbd></button>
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
.count.noticed { color: var(--accent); font-weight: 600; }
button { flex: none; height: 26px; display: flex; align-items: center; gap: 8px; padding: 0 8px 0 11px; border: 1px solid var(--workbench-border); border-radius: 3px; background: var(--elevated-background); color: var(--workbench-foreground); font: inherit; cursor: pointer; }
button:hover:not(:disabled) { background: var(--hover-background); }
button.primary { border-color: var(--accent); background: var(--accent); color: var(--accent-foreground); }
button.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 88%, black); }
button:not(:has(kbd)) { padding: 0 11px; }
button:disabled { opacity: .5; cursor: default; }
button:focus-visible { outline: 1px solid var(--accent); outline-offset: 1px; }
kbd { font: 600 10px/15px system-ui, sans-serif; min-width: 16px; text-align: center; border: 1px solid color-mix(in srgb, currentColor 45%, transparent); border-radius: 3px; padding: 0 3px; }
</style>
