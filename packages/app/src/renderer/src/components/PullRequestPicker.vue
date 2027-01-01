<script setup lang="ts">
import PullRequestNumber from "./PullRequestNumber.vue";
import { computed, nextTick, onMounted, ref, watch } from "vue";
import type { InboxKey, InboxRow } from "../../../inbox.js";
import PullRowStatus from "./PullRowStatus.vue";
import { highlight, matchesWords, ownerName, stillOpen, shortRepo } from "../pull-words.js";

/** Another pull request without leaving this one: VS Code's Quick Open, over pull requests. */
const props = defineProps<{ rows: InboxRow[]; current: InboxKey | null; }>();
const emit = defineEmits<{ close: []; choose: [row: InboxRow] }>();
const dialog = ref<HTMLDialogElement | null>(null);
const input = ref<HTMLInputElement | null>(null);
const query = ref("");
const isCurrent = (row: InboxRow): boolean => row.repoId === props.current?.repoId && row.prNumber === props.current.prNumber;
const matches = computed(() => props.rows.filter(row => stillOpen(row) && matchesWords(row, query.value)));
const landing = (): number => Math.max(0, matches.value.findIndex(row => !isCurrent(row)));
const active = ref(landing());
watch(query, () => { active.value = landing(); });
watch(active, async index => { await nextTick(); dialog.value?.querySelector(`#pull-option-${index}`)?.scrollIntoView({ block: "nearest" }); });
/** It opens over the box it came from, as Quick Open does. */
const place = ref<{ left: string; width: string }>();
onMounted(async () => {
  const box = document.querySelector(".top-bar .command")?.getBoundingClientRect();
  if (box) place.value = { left: `${box.left}px`, width: `${box.width}px` };
  dialog.value?.showModal(); await nextTick(); input.value?.focus(); });
function move(step: number): void { const size = matches.value.length; if (size) active.value = (active.value + step + size) % size; }
function choose(row = matches.value[active.value]): void { if (!row) return; dialog.value?.close(); emit("choose", row); }
function close(): void { dialog.value?.close(); emit("close"); }
</script>

<template>
  <dialog ref="dialog" class="pull-picker" :style="place" aria-label="Switch pull request" @cancel.prevent="close" @click="$event.target === dialog && close()">
    <div class="box">
      <input
        ref="input" v-model="query" type="text" role="combobox" aria-expanded="true" aria-controls="pull-options" :aria-activedescendant="matches.length ? `pull-option-${active}` : undefined"
        aria-label="Search pull requests" placeholder="Search pull requests" spellcheck="false" autocomplete="off"
        @keydown.down.prevent="move(1)" @keydown.up.prevent="move(-1)" @keydown.enter.prevent="choose()" @keydown.escape.prevent="close"
      >
      <div id="pull-options" class="options" role="listbox" aria-label="Pull requests">
        <button
          v-for="(row, index) in matches" :id="`pull-option-${index}`" :key="`${row.repoId}#${row.prNumber}`" type="button" role="option" tabindex="-1"
          class="option" :class="{ active: index === active }" :aria-selected="index === active"
          @mousemove="active = index" @click="choose(row)"
        >
          <span class="title"><template v-for="(run, at) in highlight(row.pr.title, query)" :key="at"><mark v-if="run.matched">{{ run.text }}</mark><template v-else>{{ run.text }}</template></template></span>
          <span class="meta"><span>{{ shortRepo(row.repoId) }} <PullRequestNumber :number="row.prNumber" /> · {{ ownerName(row) }}</span><span v-if="row.label" class="row-label">{{ row.label }}</span></span>
          <span class="status"><span v-if="isCurrent(row)" class="now">Open</span><PullRowStatus :row="row" /></span>
        </button>
        <p v-if="!matches.length" class="none">No matches</p>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.pull-picker { box-sizing: border-box; width: min(680px, calc(100vw - 40px)); max-width: none; max-height: none; margin: 5px 0 0; padding: 0; overflow: hidden; border: 1px solid var(--workbench-border); border-radius: var(--radius-md); background: var(--elevated-background); color: var(--workbench-foreground); box-shadow: 0 4px 18px var(--workbench-shadow); }
.pull-picker::backdrop { background: transparent; }
.box { display: flex; flex-direction: column; max-height: min(560px, calc(100vh - 80px)); }
input { flex: none; height: 28px; margin: 6px; padding: 0 8px; border: 1px solid var(--accent); border-radius: 3px; outline: 0; background: var(--input-background); color: var(--workbench-foreground); font: inherit; }
input::placeholder { color: var(--faint-foreground); }
.options { min-height: 0; overflow-y: auto; padding: 0 6px 6px; }
.options::-webkit-scrollbar { width: 10px; }
.options::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--faint-foreground) 38%, transparent); }
.option { width: 100%; min-height: 42px; display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: 0 12px; padding: 4px 10px; border: 0; border-radius: 3px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.option.active { background: var(--selection-background); }
.title { grid-column: 1; grid-row: 1; min-width: 0; line-height: 18px; overflow-wrap: anywhere; }
mark { background: none; color: var(--accent); font-weight: 700; }
.meta { grid-column: 1 / -1; grid-row: 2; display: flex; flex-wrap: wrap; column-gap: 12px; overflow: hidden; font-size: 12px; line-height: 16px; color: var(--muted-foreground); }
.row-label { position: relative; flex: none; white-space: nowrap; }
.row-label::before { content: "·"; position: absolute; left: -8px; }
.status { grid-column: 2; grid-row: 1; display: flex; gap: 8px; align-items: center; }
.now { flex: none; font-size: 12px; line-height: 18px; color: var(--muted-foreground); }
.none { margin: 0; padding: 10px; color: var(--muted-foreground); }
</style>
