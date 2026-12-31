<script setup lang="ts">
import { ArrowRight } from "@lucide/vue";
defineProps<{ done: number; total: number; disabled: boolean; detail: string; label: string }>();
const emit = defineEmits<{ finish: [] }>();
</script>
<template>
  <div class="review-footer" role="group" aria-label="Review completion">
    <span>{{ done }}/{{ total }} files reviewed</span>
    <span class="finish-detail" aria-live="polite">{{ detail }}</span>
    <button :disabled="disabled" @click="emit('finish')">{{ label }} <ArrowRight :size="14" /><kbd>f</kbd></button>
  </div>
</template>
<style scoped>
.review-footer { height: 36px; flex: none; display: flex; align-items: center; gap: 12px; padding: 0 8px; border-top: 1px solid var(--workbench-border); background: var(--panel-background); color: var(--muted-foreground); font-size: 11px; }
.finish-detail { flex: 1; }
button { border: 0; background: var(--accent); color: var(--accent-foreground); font: inherit; border-radius: var(--radius-sm); padding: 5px 9px; display: flex; align-items: center; gap: 7px; font-weight: 600; cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
kbd { font: 10px var(--mono); border: 1px solid currentColor; border-radius: 3px; padding: 1px 4px; }
</style>
