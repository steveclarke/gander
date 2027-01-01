<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef } from "vue";

/**
 * The name of whatever the pointer rests on, drawn by the window as VS Code and JetBrains do,
 * so it looks and waits the same everywhere. Anything with a `title` has one.
 */
const label = useTemplateRef<HTMLElement>("label");
const text = ref("");
const place = ref({ left: "0px", top: "0px" });
const GAP = 6;
let on: HTMLElement | null = null, taken = "", timer: ReturnType<typeof setTimeout> | undefined, at = 0, down = 0;

/** The browser would draw its own name too, so the title is held here while the pointer is on it. */
function release(): void {
  clearTimeout(timer);
  if (on) { delete on.dataset.named; if (!on.hasAttribute("title")) on.title = taken; }
  on = null;
  text.value = "";
  if (label.value?.matches(":popover-open")) label.value.hidePopover();
}
async function show(): Promise<void> {
  if (!on?.isConnected) return;
  text.value = taken;
  await nextTick();
  const node = label.value;
  if (!node || !on) return;
  node.showPopover();
  const box = on.getBoundingClientRect(), own = node.getBoundingClientRect();
  // An icon in the rail has its name beside it; everything else has it below, or above at the foot.
  const rail = on.closest<HTMLElement>(".rail");
  let left = box.width > 200 ? at : box.left + box.width / 2 - own.width / 2, top = box.bottom + GAP;
  if (rail) { left = rail.dataset.side === "right" ? box.left - own.width - GAP : box.right + GAP; top = box.top + (box.height - own.height) / 2; }
  if (top + own.height > innerHeight - 4) top = box.top - own.height - GAP;
  place.value = { left: `${Math.max(4, Math.min(innerWidth - own.width - 4, left))}px`, top: `${Math.max(4, top)}px` };
}
function over(event: PointerEvent): void {
  const moved = event.clientX !== at || event.clientY !== down;
  at = event.clientX;
  down = event.clientY;
  if (event.buttons) return;
  const next = (event.target as Element).closest<HTMLElement>("[title], [data-named]");
  if (next === on) return;
  release();
  // Something that came up under a still pointer was not pointed at.
  if (!moved || !next?.title) return;
  on = next;
  taken = next.title;
  next.dataset.named = "";
  next.removeAttribute("title");
  // Rows say little that is not already on them, so theirs waits longer.
  timer = setTimeout(show, next.matches(".tnode, .command") ? 1200 : 500);
}
const listeners = [["pointerover", over], ["pointermove", over], ["pointerdown", release], ["pointerleave", release], ["keydown", release], ["wheel", release], ["blur", release]] as const;
onMounted(() => { for (const [name, run] of listeners) (name === "pointerleave" ? document.documentElement : window).addEventListener(name, run as EventListener, { capture: true, passive: true }); });
onBeforeUnmount(() => { release(); for (const [name, run] of listeners) (name === "pointerleave" ? document.documentElement : window).removeEventListener(name, run as EventListener, { capture: true }); });
</script>

<template>
  <div ref="label" class="hover-name" popover="manual" role="tooltip" :style="place">{{ text }}</div>
</template>

<style scoped>
.hover-name { position: fixed; inset: auto; margin: 0; max-width: 420px; padding: 3px 8px; border: 1px solid var(--workbench-border); border-radius: 3px; background: var(--elevated-background); color: var(--workbench-foreground); box-shadow: 0 2px 8px var(--workbench-shadow); font-size: 12px; line-height: 17px; overflow-wrap: anywhere; pointer-events: none; }
</style>
