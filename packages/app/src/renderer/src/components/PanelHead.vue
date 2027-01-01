<script setup lang="ts">
import { Ellipsis } from "@lucide/vue";
import { beginDrag } from "../panel-drag.js";
import { VIEW_LABEL, type Side, type ViewId } from "../panels.js";

/** The title row of a view: its name, a count, its actions, and the menu that moves it. */
const props = defineProps<{ id: ViewId; detail?: string }>();
const emit = defineEmits<{ menu: [id: ViewId, at: { x: number; y: number }, keyboard: boolean]; move: [id: ViewId, side: Side, index: number | null] }>();
function openMenu(event: MouseEvent): void {
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
  emit("menu", props.id, { x: box.left, y: box.bottom + 2 }, event.detail === 0);
}
function press(event: PointerEvent): void {
  if ((event.target as HTMLElement).closest("button, input")) return;
  beginDrag(event, props.id, (side, index) => emit("move", props.id, side, index));
}
</script>

<template>
  <header class="panel-head" @pointerdown="press" @contextmenu.prevent="emit('menu', id, { x: $event.clientX, y: $event.clientY }, false)">
    <h2 :title="VIEW_LABEL[id]">{{ VIEW_LABEL[id] }}</h2>
    <span v-if="detail" class="detail">{{ detail }}</span>
    <span class="fill" />
    <slot />
    <button type="button" class="head-action" :aria-label="`Move or change ${VIEW_LABEL[id]}`" :title="`Move or change ${VIEW_LABEL[id]}`" aria-haspopup="menu" @click="openMenu"><Ellipsis :size="16" /></button>
  </header>
</template>

<style scoped>
.panel-head { height: 35px; flex: none; display: flex; align-items: center; gap: 4px; padding: 0 8px 0 16px; user-select: none; }
h2 { margin: 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; font-size: 11px; font-weight: 600; letter-spacing: .02em; text-transform: uppercase; color: var(--muted-foreground); white-space: nowrap; }
.detail { margin-left: 6px; font-size: 12px; color: var(--muted-foreground); white-space: nowrap; font-variant-numeric: tabular-nums; }
.fill { flex: 1; }
.head-action, .panel-head :slotted(.head-action) { width: 24px; height: 24px; flex: none; display: grid; place-items: center; border: 0; border-radius: var(--radius-sm); background: none; color: var(--muted-foreground); cursor: pointer; }
.head-action:hover:not(:disabled), .panel-head :slotted(.head-action:hover:not(:disabled)) { background: color-mix(in srgb, var(--workbench-foreground) 10%, transparent); color: var(--workbench-foreground); }
.panel-head :slotted(.head-action[aria-pressed="true"]) { background: var(--selection-background); color: var(--accent); }
.panel-head :slotted(.head-action:disabled) { opacity: .4; cursor: default; }
.head-action:focus-visible, .panel-head :slotted(.head-action:focus-visible) { outline: 1px solid var(--accent); }
</style>
