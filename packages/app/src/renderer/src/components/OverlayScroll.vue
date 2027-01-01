<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";

/**
 * A scroll bar that lies over the rows of the element before it, so a highlighted row
 * reaches the panel's edge. It shows while the pointer is over the panel or it is moving.
 */
const track = ref<HTMLElement | null>(null);
const thumb = ref({ top: 0, height: 0 });
const moving = ref(false);
let target: HTMLElement | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const stops: (() => void)[] = [];

function measure(): void {
  if (!target) return;
  const { scrollHeight, clientHeight, scrollTop } = target;
  if (clientHeight === 0 || scrollHeight <= clientHeight + 1) { thumb.value = { top: 0, height: 0 }; return; }
  const height = Math.max(24, clientHeight * clientHeight / scrollHeight);
  thumb.value = { height, top: scrollTop / (scrollHeight - clientHeight) * (clientHeight - height) };
}
function onScroll(): void {
  measure();
  moving.value = true;
  clearTimeout(timer);
  timer = setTimeout(() => { moving.value = false; }, 900);
}
function drag(event: PointerEvent): void {
  if (!target) return;
  const from = event.clientY, start = target.scrollTop, ratio = (target.scrollHeight - target.clientHeight) / (target.clientHeight - thumb.value.height);
  const handle = event.currentTarget as HTMLElement;
  handle.setPointerCapture(event.pointerId);
  const move = (e: PointerEvent): void => { target!.scrollTop = start + (e.clientY - from) * ratio; };
  const end = (): void => { handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", end); };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", end);
}
onMounted(() => {
  target = track.value!.previousElementSibling as HTMLElement;
  target.addEventListener("scroll", onScroll, { passive: true });
  const size = new ResizeObserver(measure);
  size.observe(target);
  const rows = new MutationObserver(measure);
  rows.observe(target, { childList: true, subtree: true });
  stops.push(() => target?.removeEventListener("scroll", onScroll), () => size.disconnect(), () => rows.disconnect());
  measure();
});
onBeforeUnmount(() => { clearTimeout(timer); stops.forEach(stop => stop()); });
</script>

<template>
  <div ref="track" class="overlay-scroll" :class="{ moving }" aria-hidden="true">
    <div v-if="thumb.height" class="thumb" :style="{ height: `${thumb.height}px`, transform: `translateY(${thumb.top}px)` }" @pointerdown.prevent="drag" />
  </div>
</template>

<style scoped>
.overlay-scroll { position: absolute; z-index: 3; inset: 0 0 0 auto; width: 10px; opacity: 0; transition: opacity .25s; pointer-events: none; }
.thumb { width: 100%; background: color-mix(in srgb, var(--faint-foreground) 38%, transparent); pointer-events: auto; }
.thumb:hover, .thumb:active { background: color-mix(in srgb, var(--faint-foreground) 60%, transparent); }
:global(.view-host:hover .overlay-scroll), .overlay-scroll.moving { opacity: 1; }
</style>
