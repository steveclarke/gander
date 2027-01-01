<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { Check } from "@lucide/vue";

export type MenuItem = { kind: "separator" } | { kind: "item"; label: string; checked?: boolean; hint?: string; title?: string; disabled?: boolean; run(): void };
const props = defineProps<{ items: MenuItem[]; at: { x: number; y: number }; label: string; keyboard: boolean }>();
const emit = defineEmits<{ close: [] }>();
const root = ref<HTMLElement | null>(null);
const place = ref({ left: props.at.x, top: props.at.y });
const from = document.activeElement instanceof HTMLElement ? document.activeElement : null;

const buttons = (): HTMLButtonElement[] => [...root.value?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []];
function close(returnFocus: boolean): void { emit("close"); if (returnFocus) from?.focus(); }
function choose(item: MenuItem & { kind: "item" }): void { close(props.keyboard); item.run(); }
function onKey(event: KeyboardEvent): void {
  const all = buttons();
  const at = all.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === "Escape" || event.key === "Tab") close(props.keyboard);
  else if (event.key === "ArrowDown") all[(at + 1) % all.length]?.focus();
  else if (event.key === "ArrowUp") all[(at <= 0 ? all.length : at) - 1]?.focus();
  else if (event.key === "Home") all[0]?.focus();
  else if (event.key === "End") all.at(-1)?.focus();
  else if (event.key === "Enter" || event.key === " ") { if (at === -1) return; all[at]!.click(); }
  else return;
  event.preventDefault();
  event.stopPropagation();
}
function onOutside(event: PointerEvent): void { if (!root.value?.contains(event.target as Node)) close(false); }
const onBlur = (): void => close(false);
onMounted(async () => {
  await nextTick();
  const box = root.value!.getBoundingClientRect();
  place.value = { left: Math.max(4, Math.min(props.at.x, window.innerWidth - box.width - 4)), top: Math.max(4, Math.min(props.at.y, window.innerHeight - box.height - 4)) };
  if (props.keyboard) buttons()[0]?.focus(); else root.value!.focus();
  window.addEventListener("pointerdown", onOutside, true);
  window.addEventListener("blur", onBlur);
});
onBeforeUnmount(() => { window.removeEventListener("pointerdown", onOutside, true); window.removeEventListener("blur", onBlur); });
</script>

<template>
  <div ref="root" class="context-menu" role="menu" :aria-label="label" tabindex="-1" data-own-keys data-app-typing="true" :style="{ left: `${place.left}px`, top: `${place.top}px`, maxHeight: label === 'Projects' ? `calc(100vh - ${place.top + 4}px)` : 'calc(100vh - 8px)' }" @keydown="onKey" @contextmenu.prevent>
    <template v-for="(item, index) in items" :key="index">
      <div v-if="item.kind === 'separator'" class="separator" role="separator" />
      <button v-else type="button" :role="item.checked === undefined ? 'menuitem' : 'menuitemradio'" :aria-checked="item.checked" :disabled="item.disabled" :title="item.title" tabindex="-1" @pointerenter="($event.currentTarget as HTMLElement).focus()" @click="choose(item)">
        <Check v-if="item.checked" :size="14" class="mark" /><span v-else class="mark" />
        <span>{{ item.label }}</span><span class="hint">{{ item.hint }}</span>
      </button>
    </template>
  </div>
</template>

<style scoped>
.context-menu { position: fixed; z-index: 60; min-width: 236px; padding: 4px; border: 1px solid var(--workbench-border); border-radius: 5px; background: var(--elevated-background); color: var(--workbench-foreground); box-shadow: 0 2px 8px var(--workbench-shadow); font-size: 13px; outline: 0; user-select: none; overflow-y: auto; }
button { width: 100%; height: 26px; display: grid; grid-template-columns: 22px 1fr auto; align-items: center; padding: 0 12px 0 4px; border: 0; border-radius: 3px; background: none; color: inherit; font: inherit; text-align: left; cursor: default; }
button:focus { outline: 0; background: var(--accent); color: var(--accent-foreground); }
button:disabled { opacity: .45; }
.mark { justify-self: center; width: 14px; }
.hint { margin-left: 24px; opacity: .75; }
.separator { height: 1px; margin: 4px 0; background: var(--workbench-border); }
</style>
