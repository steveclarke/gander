<script setup lang="ts">
import { computed } from "vue";
import { FileDiff, Files, GitPullRequest, ListChecks, Settings } from "@lucide/vue";
import type { Component } from "vue";
import { drag, beginDrag } from "../panel-drag.js";
import { isOnTop, nudge, other, VIEW_LABEL, viewsOn, type Side, type ViewId } from "../panels.js";

/** The strip of icons on one edge of the window: which view its side bar shows. */
const props = withDefaults(defineProps<{ side: Side; badge: number | null; settingsOpen?: boolean; keys: Partial<Record<ViewId, string>> }>(), { settingsOpen: undefined });
const emit = defineEmits<{
  choose: [id: ViewId];
  menu: [id: ViewId, at: { x: number; y: number }, keyboard: boolean];
  move: [id: ViewId, side: Side, index: number | null];
  settings: [];
}>();
const icon: Record<ViewId, Component> = { pulls: GitPullRequest, review: ListChecks, explorer: Files, changes: FileDiff };
const views = computed(() => viewsOn(props.side));
/** The gap a dragged icon would land in, counted without the icon being dragged. */
const gapBefore = computed<ViewId | "end" | null>(() => {
  if (drag.id === null || drag.side !== props.side || drag.index === null) return null;
  return views.value.filter(id => id !== drag.id)[drag.index] ?? "end";
});
function title(id: ViewId): string {
  const key = props.keys[id];
  const count = id === "pulls" && props.badge ? `, ${props.badge} need you` : "";
  return `${VIEW_LABEL[id]}${key ? ` (${key})` : ""}${count}`;
}
function onKeydown(event: KeyboardEvent, id: ViewId | null): void {
  if (id !== null && event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) nudge(id, event.key === "ArrowUp" ? -1 : 1);
  else if (id !== null && event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    if ((event.key === "ArrowRight") === (props.side === "left")) emit("move", id, other(props.side), null);
  } else if (id !== null && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    emit("menu", id, { x: props.side === "left" ? box.right : box.left, y: box.top + 8 }, true);
  } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    const all = [...(event.currentTarget as HTMLElement).parentElement!.querySelectorAll<HTMLElement>("button")];
    all[Math.max(0, Math.min(all.length - 1, all.indexOf(event.currentTarget as HTMLElement) + (event.key === "ArrowUp" ? -1 : 1)))]?.focus();
  } else return;
  event.preventDefault();
  event.stopPropagation();
}
</script>

<template>
  <nav class="rail" :class="side" :data-side="side" data-own-keys :aria-label="side === 'left' ? 'Views on the left' : 'Views on the right'">
    <button
      v-for="id in views" :key="id" class="rail-action" type="button"
      :class="{ active: isOnTop(id), dragging: drag.id === id, 'gap-before': gapBefore === id }"
      :data-view="id" :aria-label="title(id)" :aria-pressed="isOnTop(id)" :title="drag.id ? undefined : title(id)"
      aria-haspopup="menu"
      @click="emit('choose', id)"
      @pointerdown="beginDrag($event, id, (to, index) => emit('move', id, to, index))"
      @contextmenu.prevent="$event.clientX || $event.clientY ? emit('menu', id, { x: $event.clientX, y: $event.clientY }, false) : undefined"
      @keydown="onKeydown($event, id)"
    >
      <component :is="icon[id]" :size="22" :stroke-width="1.75" />
      <span v-if="id === 'pulls' && badge" class="badge" aria-hidden="true">{{ badge }}</span>
    </button>
    <span class="spacer" :class="{ 'gap-end': gapBefore === 'end' }" />
    <button v-if="settingsOpen !== undefined" class="rail-action" type="button" :class="{ active: settingsOpen }" aria-label="Settings (Ctrl+,)" title="Settings (Ctrl+,)" @click="emit('settings')" @keydown="onKeydown($event, null)"><Settings :size="21" :stroke-width="1.75" /></button>
  </nav>
</template>

<style scoped>
.rail { width: 48px; flex: none; display: flex; flex-direction: column; background: var(--secondary-panel-background); border-right: 1px solid var(--workbench-border); }
.rail.right { border-right: 0; border-left: 1px solid var(--workbench-border); }
.rail-action { position: relative; height: 48px; flex: none; display: grid; place-items: center; border: 0; background: none; color: var(--faint-foreground); cursor: pointer; user-select: none; touch-action: none; }
.rail-action:hover, .rail-action.active { color: var(--workbench-foreground); }
.rail-action.active::before { content: ""; position: absolute; inset-block: 0; left: 0; width: 2px; background: var(--accent); }
.rail.right .rail-action.active::before { left: auto; right: 0; }
.rail-action.dragging { opacity: .35; }
.rail-action:focus-visible { outline: 1px solid var(--accent); outline-offset: -1px; }
.gap-before::after, .gap-end::after { content: ""; position: absolute; top: -1px; left: 6px; right: 6px; height: 2px; background: var(--accent); }
.spacer { position: relative; flex: 1; }
.badge { position: absolute; right: 6px; bottom: 8px; min-width: 16px; height: 16px; padding: 0 4px; border-radius: 8px; background: var(--accent); color: var(--accent-foreground); font: 600 9.5px/16px system-ui, sans-serif; text-align: center; font-variant-numeric: tabular-nums; }
</style>
