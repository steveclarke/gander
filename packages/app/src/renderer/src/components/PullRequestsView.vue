<script setup lang="ts">
import PullRequestNumber from "./PullRequestNumber.vue";
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import { ListFilter, RefreshCw, X } from "@lucide/vue";
import type { InboxKey, InboxRow, InboxSnapshot } from "../../../inbox.js";
import type { Side, ViewId } from "../panels.js";
import { matchesWords, ownerName, shortRepo, stillOpen } from "../pull-words.js";
import { api } from "../api.js";
import OverlayScroll from "./OverlayScroll.vue";
import PanelHead from "./PanelHead.vue";
import PullRequestAvatar from "./PullRequestAvatar.vue";
import PullRowStatus from "./PullRowStatus.vue";

/** Every open pull request, at the full height of the side bar. */
const props = defineProps<{ snapshot: InboxSnapshot | null; selected: InboxKey | null; checking: boolean; checkedText: string }>();
const emit = defineEmits<{
  open: [row: InboxRow];
  refresh: [];
  leave: [];
  menu: [id: ViewId, at: { x: number; y: number }, keyboard: boolean];
  move: [id: ViewId, side: Side, index: number | null];
}>();

const query = ref("");
const list = ref<HTMLElement | null>(null);
const filter = ref<HTMLInputElement | null>(null);
const keyOf = (row: InboxKey): string => JSON.stringify([row.repoId, row.prNumber]);
const selectedKey = computed(() => props.selected && keyOf(props.selected));

// Rows do not move under a resting pointer: a background read waits until it leaves.
const held = shallowRef<{ snapshot: InboxSnapshot; progress: Map<string, InboxRow["progress"]> } | null>(null);
const live = computed(() => props.snapshot?.rows ?? []);
const openCount = computed(() => live.value.filter(stillOpen).length);
const rows = computed(() => (held.value?.snapshot.rows ?? live.value).filter(stillOpen));
function hold(): void { if (!held.value && live.value.length && props.snapshot) held.value = { snapshot: props.snapshot, progress: new Map() }; }
const pointerInside = ref(false);
function release(): void {
  if (!pointerInside.value && !list.value?.closest(".pulls-view")?.contains(document.activeElement)) held.value = null;
}

const repositoryQuery = ref<string | null>(null);
async function updateRepositoryQuery(value = query.value): Promise<void> {
  const name = value.trim().toLowerCase();
  repositoryQuery.value = Object.keys(props.snapshot?.repositories ?? {}).some(repoId => repoId.toLowerCase() === name) ? name : null;
  if (!name.includes("/") || !api) return;
  try {
    const repos = await api.listRepos();
    if (query.value === value) repositoryQuery.value = repos.some(repo => repo.repoId.toLowerCase() === name) ? name : null;
  } catch { /* The inbox still has its last known repository names. */ }
}
watch(query, value => { void updateRepositoryQuery(value); });
const shown = computed(() => {
  // Filter against the held facts, then apply an explicit Finish's progress in place.
  const matches = query.value ? rows.value.filter(row => repositoryQuery.value ? row.repoId.toLowerCase() === repositoryQuery.value : matchesWords(row, query.value)) : rows.value;
  return matches.map(row => {
    const progress = held.value?.progress.get(keyOf(row));
    return progress ? { ...row, progress } : row;
  });
});
const found = computed(() => shown.value.length);
const problems = computed(() => {
  const current = held.value?.snapshot ?? props.snapshot;
  const errors = new Map<string, { message: string; detail: string }>();
  for (const [repoId, source] of Object.entries(current?.repositories ?? {})) {
    if (!source.error) continue;
    const name = shortRepo(repoId);
    const message = /no github token/i.test(source.error) ? `Sign in to GitHub for ${name}.`
      : /forbidden|not authorized|bad credentials|not accessible|\b40[13]\b/i.test(source.error) ? `This sign-in cannot see ${name}.`
      : `GitHub did not answer for ${name}.`;
    errors.set(`github:${repoId}`, { message, detail: source.error });
  }
  for (const row of current?.rows ?? []) {
    if (row.service.error) errors.set(`service:${row.repoId}`, { message: `The review server did not answer for ${shortRepo(row.repoId)}.`, detail: row.service.error });
  }
  return [...errors.entries()];
});
const answered = computed(() => Object.values(props.snapshot?.repositories ?? {}).some(source => source.observedAt !== null));
const initialReading = computed(() => !props.snapshot || !answered.value && !rows.value.length && (props.snapshot.sequence === 0 || props.snapshot.refreshing));

const stops = (): HTMLElement[] => [...list.value?.querySelectorAll<HTMLElement>(".pull-row") ?? []];
function onListKey(event: KeyboardEvent): void {
  const all = stops();
  const at = all.indexOf(document.activeElement as HTMLElement);
  const go = (index: number): void => { all[Math.max(0, Math.min(all.length - 1, index))]?.focus(); };
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (["ArrowDown", "j"].includes(event.key)) go(at + 1);
  else if (["ArrowUp", "k"].includes(event.key)) { if (at <= 0) filter.value?.focus(); else go(at - 1); }
  else if (event.key === "Home") go(0);
  else if (event.key === "End") go(all.length - 1);
  else if (event.key === "/") filter.value?.focus();
  else if (event.key === "Escape") { if (query.value) query.value = ""; else emit("leave"); }
  else return;
  event.preventDefault();
  event.stopPropagation();
}
function onFilterKey(event: KeyboardEvent): void {
  if (event.key === "ArrowDown") list.value?.querySelector<HTMLElement>(".pull-row")?.focus();
  else if (event.key === "Enter") { const row = shown.value[0]; if (row && query.value) choose(row); else return; }
  else if (event.key === "Escape") { if (query.value) query.value = ""; else emit("leave"); }
  else return;
  event.preventDefault();
  event.stopPropagation();
}

let kept = 0;
let parked: number | null = null;
/** The review that was open when the list was last on screen. */
let seenWith: string | null = null;
function choose(row: InboxRow): void {
  seenWith = keyOf(row);
  if (list.value) kept = parked = list.value.scrollTop;
  emit("open", row);
  void nextTick(() => { if (list.value?.offsetParent) parked = null; });
}
watch(selectedKey, key => { if (list.value?.offsetParent) seenWith = key; });
defineExpose({
  /** Puts the keyboard on the review that is open, or on the first row. */
  async focus(): Promise<void> {
    void updateRepositoryQuery();
    await nextTick();
    const place = parked ?? kept;
    if (list.value && list.value.scrollTop !== place) list.value.scrollTop = place;
    kept = place;
    parked = null;
    const row = list.value?.querySelector<HTMLElement>(".pull-row.selected") ?? list.value?.querySelector<HTMLElement>(".pull-row");
    row?.focus({ preventScroll: true });
    // The list opens as it was left. Only a review opened some other way is brought into view.
    const moved = seenWith !== selectedKey.value;
    seenWith = selectedKey.value;
    if (moved && row && list.value) {
      const box = list.value.getBoundingClientRect(), own = row.getBoundingClientRect();
      if (own.top < box.top || own.bottom > box.bottom) row.scrollIntoView({ block: "nearest" });
    }
  },
  updateRow(key: InboxKey): void {
    const row = live.value.find(candidate => keyOf(candidate) === keyOf(key));
    if (held.value && row) held.value = { ...held.value, progress: new Map(held.value.progress).set(keyOf(key), row.progress) };
  },
  async focusAfter(key: InboxKey): Promise<void> {
    await nextTick();
    const all = stops();
    const at = all.findIndex(row => row.dataset.inboxKey === keyOf(key));
    (all[at + 1] ?? all[0])?.focus();
  },
  focusFilter(): void { void updateRepositoryQuery(); void nextTick(() => { filter.value?.focus(); filter.value?.select(); }); },
  filterRepository(repoId: string): void { query.value = repoId; },
  clearHeld(): void { held.value = null; },
});
</script>

<template>
  <section class="pulls-view" aria-label="Pull Requests" @pointerenter="pointerInside = true; hold()" @pointerleave="pointerInside = false; release()" @focusin="hold()" @focusout="() => { void nextTick(release); }">
    <PanelHead id="pulls" :detail="answered || live.length ? (query ? `${found}/${openCount}` : `${openCount} open`) : undefined" @menu="(...a) => emit('menu', ...a)" @move="(...a) => emit('move', ...a)">
      <span class="checked" role="status" :title="checkedText ? `Last checked: ${checkedText}` : undefined" :aria-label="`Last checked: ${checkedText}`">{{ checkedText }}</span>
      <button type="button" class="head-action" aria-label="Refresh" title="Refresh (F5)" :disabled="checking" @click="emit('refresh')"><RefreshCw :size="14" :class="{ spin: checking }" /></button>
    </PanelHead>
    <label class="filter">
      <span class="filter-icon" title="Filter (/)"><ListFilter :size="14" aria-hidden="true" /></span>
      <input ref="filter" v-model="query" type="text" spellcheck="false" autocomplete="off" placeholder="Filter pull requests" aria-label="Filter pull requests" @keydown="onFilterKey">
      <button v-if="query" type="button" aria-label="Clear filter" title="Clear filter" @click="query = ''; filter?.focus()"><X :size="14" /></button>
    </label>
    <div v-if="problems.length" class="problem" role="status">
      <p v-for="[key, problem] in problems" :key="key" :title="problem.detail">{{ problem.message }}</p>
      <p v-if="rows.length">Cached results</p>
    </div>
    <div class="scroll-host">
    <div ref="list" class="list" data-own-keys role="group" aria-label="Open pull requests" @keydown="onListKey" @scroll.passive="kept = parked === null && list?.offsetParent ? list.scrollTop : kept">
      <button v-for="row in shown" :key="keyOf(row)" type="button" class="pull-row" :class="{ selected: keyOf(row) === selectedKey }" :data-inbox-key="keyOf(row)" :aria-current="keyOf(row) === selectedKey ? 'true' : undefined" @click="choose(row)">
        <PullRequestAvatar :owner="row.pr.owner" />
        <span class="title">{{ row.pr.title }}</span>
        <span class="meta"><span class="identity">{{ shortRepo(row.repoId) }} <PullRequestNumber :number="row.prNumber" /> · <span class="pr-owner-name" :title="row.pr.owner?.login">{{ ownerName(row) }}</span></span><span v-if="row.label" class="row-label" :class="{ consumed: row.label === 'Ready for review' && row.progress.finished }">{{ row.label }}</span></span>
        <PullRowStatus :row="row" />
      </button>
      <p v-if="initialReading" class="note" role="status">Loading pull requests…</p>
      <p v-else-if="!problems.length && !rows.length && answered" class="note">No open pull requests</p>
      <p v-else-if="!problems.length && !rows.length" class="note">No repositories</p>
      <p v-else-if="query && !found && rows.length" class="note">No matches</p>
    </div>
    <OverlayScroll />
    </div>
  </section>
</template>

<style scoped>
.pulls-view { height: 100%; display: flex; flex-direction: column; container: pulls / inline-size; }
.pulls-view :deep(.panel-head) { gap: 3px; }
.checked { font-size: 11px; color: var(--faint-foreground); white-space: nowrap; }
@container pulls (max-width: 262px) { .checked { display: none; } }
.filter { flex: none; height: 26px; margin: 2px 10px 8px 12px; padding: 0 4px 0 7px; display: flex; align-items: center; gap: 6px; border: 1px solid var(--workbench-border); border-radius: 3px; background: var(--input-background); color: var(--faint-foreground); }
.filter-icon { display: grid; }
.filter:focus-within { border-color: var(--accent); }
.filter input { flex: 1; min-width: 0; border: 0; outline: 0; background: none; color: var(--workbench-foreground); font: inherit; }
.filter input::placeholder { color: var(--faint-foreground); }
.filter button { display: grid; place-items: center; width: 20px; height: 20px; border: 0; border-radius: 3px; background: none; color: inherit; cursor: pointer; }
.filter button:hover { background: var(--hover-background); }
.scroll-host { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.list { position: relative; flex: 1; min-height: 0; overflow-y: auto; scrollbar-width: none; }
.pull-row { width: 100%; display: grid; grid-template-columns: 20px minmax(0, 1fr) auto; align-items: start; gap: 1px 9px; padding: 7px 12px 8px 14px; border: 0; background: none; color: var(--workbench-foreground); font: inherit; text-align: left; cursor: pointer; scroll-margin-block: 4px; }
.pull-row:focus-visible { outline: 1px solid var(--accent); outline-offset: -1px; }
.pull-row:hover { background: var(--hover-background); }
.pull-row.selected { background: var(--selection-background); box-shadow: inset 2px 0 0 var(--accent); }
.pull-row :deep(.pr-avatar) { width: 20px; height: 20px; margin-top: 1px; grid-column: 1; grid-row: 1 / 3; }
.title { grid-column: 2; grid-row: 1; min-width: 0; font-size: 13px; line-height: 18px; overflow-wrap: anywhere; }
.meta { grid-column: 2 / -1; grid-row: 2; display: flex; flex-wrap: wrap; column-gap: 12px; overflow: hidden; font-size: 12px; line-height: 17px; color: var(--faint-foreground); }
.identity { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.row-label { position: relative; flex: none; white-space: nowrap; }
/* The separator occupies the gap on a shared line and is clipped when the label wraps. */
.row-label::before { content: "·"; position: absolute; left: -8px; }
/* A finished handoff loses its label without changing the held row height. */
.row-label.consumed { visibility: hidden; }
.pull-row :deep(.row-status) { grid-column: 3; grid-row: 1; justify-self: end; }
.meta { color: var(--faint-foreground); }
.problem { margin: 0 12px 8px; color: var(--danger); font-size: 12px; max-height: 25%; overflow: auto; overflow-wrap: anywhere; }
.problem p { margin: 0 0 4px; }
.note { margin: 0; padding: 14px 16px; color: var(--muted-foreground); font-size: 12px; }
</style>
