<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import { ChevronDown, ChevronRight, CircleX, Clock, ListFilter, RefreshCw, X } from "@lucide/vue";
import type { InboxKey, InboxRow, InboxSnapshot } from "../../../inbox.js";
import type { Side, ViewId } from "../panels.js";
import { age, clock, finishedAt, matchesWords, ownerName, reasonFor, SECTIONS, sectionOf, shortRepo, stillOpen, type SectionId } from "../pull-words.js";
import { api } from "../api.js";
import OverlayScroll from "./OverlayScroll.vue";
import PanelHead from "./PanelHead.vue";
import PullRequestAvatar from "./PullRequestAvatar.vue";

/** Every open pull request, in sections, at the full height of the side bar. */
const props = defineProps<{ snapshot: InboxSnapshot | null; selected: InboxKey | null; checking: boolean; checkedText: string }>();
const emit = defineEmits<{
  open: [row: InboxRow];
  refresh: [];
  leave: [];
  menu: [id: ViewId, at: { x: number; y: number }, keyboard: boolean];
  move: [id: ViewId, side: Side, index: number | null];
}>();

const HEAD = 26;
const COLLAPSED = "gander.pulls-collapsed";
const query = ref("");
const collapsed = ref(new Set<SectionId>(JSON.parse(localStorage.getItem(COLLAPSED) ?? "[]") as SectionId[]));
watch(collapsed, value => localStorage.setItem(COLLAPSED, JSON.stringify([...value])));
const list = ref<HTMLElement | null>(null);
const filter = ref<HTMLInputElement | null>(null);
const keyOf = (row: InboxKey): string => JSON.stringify([row.repoId, row.prNumber]);
const selectedKey = computed(() => props.selected && keyOf(props.selected));
const viewer = computed(() => props.snapshot?.viewer);

// Rows do not move under a resting pointer: a background read waits until it leaves.
const held = shallowRef<InboxSnapshot | null>(null);
const live = computed(() => props.snapshot?.rows ?? []);
const openCount = computed(() => live.value.filter(stillOpen).length);
const rows = computed(() => held.value?.rows ?? live.value);
function hold(): void { if (!held.value && live.value.length) held.value = props.snapshot; }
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
const sections = computed(() => SECTIONS.map(section => {
  const all = rows.value.filter(row => sectionOf(row) === section.id);
  const shown = query.value ? all.filter(row => repositoryQuery.value ? row.repoId.toLowerCase() === repositoryQuery.value : matchesWords(row, viewer.value, query.value)) : all;
  return { ...section, total: all.length, rows: shown, open: query.value !== "" || !collapsed.value.has(section.id) };
}));
const found = computed(() => sections.value.reduce((sum, section) => sum + section.rows.length, 0));
const problems = computed(() => {
  const current = held.value ?? props.snapshot;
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

/** Why it is in its group; for one already reviewed, when that was. */
function why(row: InboxRow): string {
  const at = finishedAt(row);
  return at ? `You finished it ${age(at)}` : reasonFor(row);
}

function toggle(id: SectionId, event: MouseEvent): void {
  const head = event.currentTarget as HTMLElement;
  const next = new Set(collapsed.value);
  const first = head.nextElementSibling as HTMLElement | null;
  const box = list.value!;
  // A heading resting at the top or bottom edge stands for rows that are out of sight.
  // Pressing it goes to them, as VS Code's sticky rows do; only a heading that is in its
  // own place folds.
  if (!next.has(id) && first?.classList.contains("pull-row")) {
    const row = first.getBoundingClientRect();
    const own = head.getBoundingClientRect();
    if (Math.abs(row.top - own.bottom) > 2) { box.scrollTop += row.top - box.getBoundingClientRect().top - HEAD * (SECTIONS.findIndex(section => section.id === id) + 1); return; }
  }
  if (next.has(id)) next.delete(id); else next.add(id);
  collapsed.value = next;
}

const stops = (): HTMLElement[] => [...list.value?.querySelectorAll<HTMLElement>(".section-head, .pull-row") ?? []];
function onListKey(event: KeyboardEvent): void {
  const all = stops();
  const at = all.indexOf(document.activeElement as HTMLElement);
  const go = (index: number): void => { all[Math.max(0, Math.min(all.length - 1, index))]?.focus(); };
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (["ArrowDown", "j"].includes(event.key)) go(at + 1);
  else if (["ArrowUp", "k"].includes(event.key)) { if (at <= 0) filter.value?.focus(); else go(at - 1); }
  else if (event.key === "Home") go(0);
  else if (event.key === "End") go(all.length - 1);
  else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    const head = all.slice(0, at + 1).reverse().find(stop => stop.classList.contains("section-head"));
    const id = head?.dataset.section as SectionId | undefined;
    if (!id || query.value) return;
    const next = new Set(collapsed.value);
    if (event.key === "ArrowLeft") { next.add(id); head!.focus(); } else next.delete(id);
    collapsed.value = next;
  } else if (event.key === "/") filter.value?.focus();
  else if (event.key === "Escape") { if (query.value) query.value = ""; else emit("leave"); }
  else return;
  event.preventDefault();
  event.stopPropagation();
}
function onFilterKey(event: KeyboardEvent): void {
  if (event.key === "ArrowDown") list.value?.querySelector<HTMLElement>(".pull-row")?.focus();
  else if (event.key === "Enter") { const row = sections.value.flatMap(section => section.rows)[0]; if (row && query.value) choose(row); else return; }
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
      if (own.top < box.top + HEAD || own.bottom > box.bottom - HEAD) row.scrollIntoView({ block: "nearest" });
    }
  },
  focusFilter(): void { void updateRepositoryQuery(); void nextTick(() => { filter.value?.focus(); filter.value?.select(); }); },
  filterRepository(repoId: string): void { query.value = repoId; },
  clearHeld(): void { held.value = null; },
});
</script>

<template>
  <section class="pulls-view" aria-label="Pull Requests" @pointerenter="pointerInside = true; hold()" @pointerleave="pointerInside = false; release()" @focusin="hold()" @focusout="() => { void nextTick(release); }">
    <PanelHead id="pulls" :detail="answered || live.length ? (query ? `${found} of ${live.length}` : `${openCount} open`) : undefined" @menu="(...a) => emit('menu', ...a)" @move="(...a) => emit('move', ...a)">
      <span class="checked" role="status" :title="checkedText ? `Last checked: ${checkedText}` : undefined" :aria-label="`Last checked: ${checkedText}`">{{ checkedText }}</span>
      <button type="button" class="head-action" aria-label="Check for changes now" title="Check for changes now (F5)" :disabled="checking" @click="emit('refresh')"><RefreshCw :size="14" :class="{ spin: checking }" /></button>
    </PanelHead>
    <label class="filter">
      <span class="filter-icon" title="Filter the list (/)"><ListFilter :size="14" aria-hidden="true" /></span>
      <input ref="filter" v-model="query" type="text" spellcheck="false" autocomplete="off" placeholder="Filter by title, project, person" aria-label="Filter pull requests" @keydown="onFilterKey">
      <button v-if="query" type="button" aria-label="Clear the filter" title="Clear the filter" @click="query = ''; filter?.focus()"><X :size="14" /></button>
    </label>
    <div v-if="problems.length" class="problem" role="status">
      <p v-for="[key, problem] in problems" :key="key" :title="problem.detail">{{ problem.message }}</p>
      <p v-if="rows.length">Showing what was last known.</p>
    </div>
    <div class="scroll-host">
    <div ref="list" class="list" data-own-keys role="group" aria-label="Open pull requests" @keydown="onListKey" @scroll.passive="kept = parked === null && list?.offsetParent ? list.scrollTop : kept">
      <template v-for="(section, index) in sections" :key="section.id">
        <button type="button" class="section-head" :data-section="section.id" :aria-expanded="section.open" :style="{ top: `${index * HEAD}px`, bottom: `${(sections.length - 1 - index) * HEAD}px` }" @click="toggle(section.id, $event)">
          <span class="fold" :title="`Show or hide ${section.title}`"><component :is="section.open ? ChevronDown : ChevronRight" :size="14" aria-hidden="true" /></span>
          <span>{{ section.title }}</span>
          <span class="count" :class="{ needs: section.id === 'needs' && section.total > 0 }">{{ query ? `${section.rows.length} of ${section.total}` : section.total }}</span>
        </button>
        <template v-if="section.open">
          <button v-for="row in section.rows" :key="keyOf(row)" type="button" class="pull-row" :class="{ selected: keyOf(row) === selectedKey }" :data-inbox-key="keyOf(row)" :aria-current="keyOf(row) === selectedKey ? 'true' : undefined" @click="choose(row)">
            <PullRequestAvatar :owner="row.pr.owner" />
            <span class="words">
              <span class="title">{{ row.pr.title }}</span>
              <span v-if="section.id !== 'drafts'" class="reason" :class="{ needs: row.needsYou }" :title="finishedAt(row) ? clock(finishedAt(row)!) : undefined">{{ why(row) }}</span>
              <span class="meta">{{ shortRepo(row.repoId) }} #{{ row.prNumber }} · <span class="pr-owner-name" :title="row.pr.owner?.login">{{ ownerName(row, viewer) }}</span><template v-if="sectionOf(row) === 'drafts'"> · {{ age(row.updatedAt) }}</template></span>
            </span>
            <span v-if="row.checks === 'FAILURE' || row.checks === 'ERROR'" class="failed" role="img" aria-label="Checks failed" title="Checks failed"><CircleX :size="14" /></span>
            <span v-else-if="row.checks === 'PENDING'" class="pending" role="img" aria-label="Checks running" title="Checks running"><Clock :size="14" /></span>
          </button>
        </template>
      </template>
      <p v-if="initialReading" class="note" role="status">Reading pull requests…</p>
      <p v-else-if="!problems.length && !rows.length && answered" class="note">No open pull requests.</p>
      <p v-else-if="!problems.length && !rows.length" class="note">Open a repository to see its pull requests.</p>
      <p v-else-if="query && !found && rows.length" class="note">Nothing matches “{{ query }}”.</p>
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
.filter-icon, .fold { display: grid; }
.filter:focus-within { border-color: var(--accent); }
.filter input { flex: 1; min-width: 0; border: 0; outline: 0; background: none; color: var(--workbench-foreground); font: inherit; }
.filter input::placeholder { color: var(--faint-foreground); }
.filter button { display: grid; place-items: center; width: 20px; height: 20px; border: 0; border-radius: 3px; background: none; color: inherit; cursor: pointer; }
.filter button:hover { background: var(--hover-background); }
.scroll-host { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.list { position: relative; flex: 1; min-height: 0; overflow-y: auto; scrollbar-width: none; }
.section-head { position: sticky; z-index: 2; width: 100%; height: 26px; display: flex; align-items: center; gap: 4px; padding: 0 12px 0 6px; border: 0; border-top: 1px solid var(--workbench-border); background: var(--secondary-panel-background); color: var(--workbench-foreground); font-family: inherit; font-size: 12px; font-weight: 600; line-height: 1; text-align: left; cursor: pointer; }
.section-head:first-child { border-top-color: transparent; }
.section-head:focus-visible, .pull-row:focus-visible { outline: 1px solid color-mix(in srgb, var(--accent) 55%, transparent); outline-offset: -1px; }
.count { margin-left: auto; min-width: 20px; height: 17px; padding: 0 6px; border-radius: 9px; background: var(--badge-background); color: var(--muted-foreground); font: 600 11px/17px system-ui, sans-serif; text-align: center; font-variant-numeric: tabular-nums; }
.count.needs { background: var(--accent); color: var(--accent-foreground); }
.pull-row { width: 100%; display: flex; align-items: flex-start; gap: 9px; padding: 7px 12px 8px 14px; border: 0; background: none; color: var(--workbench-foreground); font: inherit; text-align: left; cursor: pointer; scroll-margin-block: 104px; }
.pull-row:hover { background: var(--hover-background); }
.pull-row.selected { background: var(--selection-background); box-shadow: inset 2px 0 0 var(--accent); }
.pull-row :deep(.pr-avatar) { width: 20px; height: 20px; margin-top: 1px; }
.words { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.title { font-size: 13px; line-height: 18px; overflow-wrap: anywhere; }
.reason, .meta { font-size: 12px; line-height: 17px; color: var(--muted-foreground); }
.reason.needs { color: var(--accent); font-weight: 500; }
.meta { color: var(--faint-foreground); }
.failed, .pending { flex: none; display: grid; place-items: center; width: 18px; height: 18px; margin: 1px -2px 0 0; }
.failed { color: var(--danger); }
.pending { color: var(--faint-foreground); }
.problem { margin: 0 12px 8px; color: var(--danger); font-size: 12px; max-height: 25%; overflow: auto; overflow-wrap: anywhere; }
.problem p { margin: 0 0 4px; }
.note { margin: 0; padding: 14px 16px; color: var(--muted-foreground); font-size: 12px; }
</style>
