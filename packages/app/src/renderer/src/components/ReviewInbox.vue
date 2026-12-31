<script setup lang="ts">
import { computed, ref, shallowRef, watch, nextTick } from "vue";
import { CheckCircle2, CircleAlert, Clock, RefreshCw, Layers3 } from "@lucide/vue";
import PullRequestAvatar from "./PullRequestAvatar.vue";
import Splitter from "./Splitter.vue";
import { compactInboxWidth, fullInboxWidth } from "../layout.js";
import type { InboxKey, InboxRow, InboxSnapshot } from "../../../inbox.js";

const props = defineProps<{ snapshot: InboxSnapshot | null; scope: string | null; selected: InboxKey | null; expanded: boolean; serviceUnavailable?: boolean; closedAs?: "merged" | "closed" }>();
const emit = defineEmits<{ select: [row: InboxRow]; toggle: []; refresh: [] }>();
const readyOnly = ref(false);
const pointer = ref(false);
let explicitRefresh = false;
const focused = ref(false);
const list = ref<HTMLElement | null>(null);
const frozen = shallowRef<InboxRow[] | null>(null);
const keyOf = (row: InboxKey) => JSON.stringify([row.repoId, row.prNumber]);
const selectedKey = computed(() => props.selected && keyOf(props.selected));
const unavailable = computed(() => Object.entries(props.snapshot?.repositories ?? {})
  .filter(([repoId, source]) => (!props.scope || repoId === props.scope) && source.error));
const rowUnavailable = computed(() => props.snapshot?.rows.some(row => (!props.scope || row.repoId === props.scope) && (row.service.error || row.github.error || row.content.error)) ?? false);
const retained = shallowRef<InboxRow | null>(null);
watch([() => props.snapshot, selectedKey], () => {
  const current = props.snapshot?.rows.find(row => keyOf(row) === selectedKey.value);
  if (current) retained.value = current;
  else if (retained.value && keyOf(retained.value) !== selectedKey.value) retained.value = null;
}, { immediate: true });
const rows = computed(() => {
  const available = [...(props.snapshot?.rows ?? [])];
  if (retained.value && selectedKey.value === keyOf(retained.value) && !available.some(row => keyOf(row) === selectedKey.value)) {
    available.push({ ...retained.value, needsYou: false, reason: props.closedAs === "merged" ? "Merged" : props.closedAs === "closed" ? "Closed" : retained.value.reason });
  }
  return available.filter(row => (!props.scope || row.repoId === props.scope || keyOf(row) === selectedKey.value) &&
    ((props.expanded && !readyOnly.value) || row.needsYou || keyOf(row) === selectedKey.value));
});
const visibleRows = computed(() => frozen.value ?? rows.value);
const panelWidth = computed({ get: () => props.expanded ? fullInboxWidth.value : compactInboxWidth.value,
  set: value => { if (props.expanded) fullInboxWidth.value = value; else compactInboxWidth.value = value; } });
const group = (row: InboxRow) => row.needsYou ? "Needs you" : row.reason === "Draft" ? "Drafts" : ["Reviewed", "Merged", "Closed"].includes(row.reason) ? "Finished" : "Waiting and other open PRs";
type RowGroup = { key: string; stack?: { size: number }; rows: InboxRow[] };
const sections = computed(() => {
  const sections: { title: string; groups: RowGroup[] }[] = [];
  for (const row of visibleRows.value) {
    const title = props.expanded ? group(row) : row.needsYou ? "" : "Current review";
    let section = sections.find(section => section.title === title);
    if (!section) { section = { title, groups: [] }; sections.push(section); }
    const stack = row.pr.stack;
    const key = stack ? `${row.repoId}#stack-${stack.id}` : keyOf(row);
    let bucket = section.groups.find(group => group.key === key);
    if (!bucket) { bucket = { key, stack: stack ?? undefined, rows: [] }; section.groups.push(bucket); }
    bucket.rows.push(row);
  }
  for (const section of sections) for (const bucket of section.groups) {
    if (bucket.stack) bucket.rows.sort((a, b) => a.pr.stack!.position - b.pr.stack!.position);
  }
  return sections;
});
const latest = computed(() => new Map((props.snapshot?.rows ?? []).map(row => [keyOf(row), row])));
function reason(row: InboxRow): string {
  const status = latest.value.get(keyOf(row));
  if (status?.github.error) return "GitHub unavailable";
  if (status?.service.error) return "Review service unavailable";
  if (status?.content.error) return "Diff unavailable";
  if (keyOf(row) === selectedKey.value && props.closedAs) return props.closedAs === "merged" ? "Merged" : "Closed";
  return latest.value.get(keyOf(row))?.reason ?? row.reason;
}
function hold(): void { if (!explicitRefresh && rows.value.length) frozen.value ??= rows.value; }
function refreshNow(): void { explicitRefresh = true; frozen.value = null; emit("refresh"); }
async function release(): Promise<void> {
  if (pointer.value || focused.value) return;
  const anchor = Array.from(list.value?.querySelectorAll<HTMLElement>("[data-inbox-key]") ?? [])
    .find(element => element.offsetTop + element.offsetHeight > (list.value?.scrollTop ?? 0));
  const key = anchor?.dataset.inboxKey;
  const offset = anchor && list.value ? anchor.offsetTop - list.value.scrollTop : 0;
  frozen.value = null;
  await nextTick();
  const replacement = Array.from(list.value?.querySelectorAll<HTMLElement>("[data-inbox-key]") ?? []).find(element => element.dataset.inboxKey === key);
  if (replacement && list.value) list.value.scrollTop = replacement.offsetTop - offset;
}
function select(row: InboxRow): void {
  emit("select", row);
  frozen.value = null;
}
function onFocusOut(event: FocusEvent): void {
  if ((event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) return;
  focused.value = false;
  void release();
}
function onKey(event: KeyboardEvent): void {
  if (!["j", "k", "ArrowDown", "ArrowUp"].includes(event.key)) return;
  const buttons = Array.from(list.value?.querySelectorAll<HTMLButtonElement>(".inbox-row") ?? []);
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const direction = ["j", "ArrowDown"].includes(event.key) ? 1 : -1;
  buttons[Math.max(0, Math.min(buttons.length - 1, index + direction))]?.focus();
  event.preventDefault();
  event.stopPropagation();
}
watch([() => props.scope, () => props.expanded, readyOnly], () => { frozen.value = null; });
watch(rows, () => { if (pointer.value || focused.value) hold(); });
watch(() => props.snapshot, snapshot => { if (explicitRefresh) { explicitRefresh = false; frozen.value = null; } if (!snapshot) { frozen.value = null; retained.value = null; } });
</script>

<template>
  <aside class="review-inbox" :class="{ expanded }" :style="{ width: `${panelWidth}px` }" aria-label="Pull Requests" @pointerenter="pointer = true; hold()" @pointerleave="pointer = false; release()" @focusin="focused = true; hold()" @focusout="onFocusOut" @keydown="onKey">
    <header><strong>{{ expanded ? 'Pull requests' : 'Needs you' }}</strong><span v-if="snapshot?.refreshing" class="refreshing" role="status" title="Refreshing pull requests">Refreshing…</span><button :class="{ failed: unavailable.length || rowUnavailable || serviceUnavailable }" aria-label="Refresh pull requests" :title="unavailable.length || rowUnavailable || serviceUnavailable ? 'Some projects unavailable; retry' : 'Refresh pull requests'" @click="refreshNow"><CircleAlert v-if="unavailable.length || rowUnavailable || serviceUnavailable" :size="13" /><RefreshCw v-else :size="13" /></button><button @click="emit('toggle')" :aria-label="expanded ? 'Close full list' : 'Show all pull requests'">Q</button></header>
    <div v-if="expanded" class="inbox-filters"><button :aria-pressed="!readyOnly" @click="readyOnly = false">All PRs</button><button :aria-pressed="readyOnly" @click="readyOnly = true">Needs you</button></div>
    
    <div ref="list" class="inbox-list" role="listbox" aria-label="Open pull requests">
      <template v-for="section in sections" :key="section.title">
        <div v-if="section.title" class="group-label">{{ section.title }}</div>
        <div v-for="bucket in section.groups" :key="bucket.key" :class="{ 'stack-group': bucket.stack }" :role="bucket.stack ? 'group' : undefined" :aria-label="bucket.stack ? `Stack of ${bucket.stack.size} pull requests` : undefined">
          <div v-if="bucket.stack" class="stack-heading"><Layers3 :size="13" /> Stack · Base first</div>
      <button v-for="row in bucket.rows" :key="keyOf(row)" class="inbox-row" role="option" :aria-selected="keyOf(row) === selectedKey" :class="{ selected: keyOf(row) === selectedKey }" :data-inbox-key="keyOf(row)" :aria-current="keyOf(row) === selectedKey ? 'true' : undefined" @click="select(row)">
        <PullRequestAvatar :owner="latest.get(keyOf(row))?.pr.owner ?? row.pr.owner" />
        <span class="row-main">
          <span class="row-title">{{ row.pr.title }}</span>
          <span class="row-secondary">
          <span class="row-meta">{{ row.repoId.split('/').at(-1) }} #{{ row.prNumber }} · <span class="pr-owner-name" :title="latest.get(keyOf(row))?.pr.owner?.login ?? row.pr.owner?.login">{{ latest.get(keyOf(row))?.pr.owner?.name ?? row.pr.owner?.name ?? 'Unknown' }}</span></span>
          <span class="row-reason" :title="[row.github.error, row.service.error, row.content.error].filter(Boolean).join(' · ')" :class="{ ready: latest.get(keyOf(row))?.needsYou }">{{ reason(row) }}<span v-if="row.pr.stack"> · {{ row.pr.stack.position }}/{{ row.pr.stack.size }}</span></span>
          </span>
        </span>
        <span class="check-mark" :title="latest.get(keyOf(row))?.checks ?? ''"><CircleAlert v-if="['FAILURE','ERROR'].includes(latest.get(keyOf(row))?.checks ?? '')" :size="12" class="failed"/><Clock v-else-if="latest.get(keyOf(row))?.checks === 'PENDING'" :size="12"/><CheckCircle2 v-else-if="expanded && latest.get(keyOf(row))?.checks === 'SUCCESS'" :size="12"/></span>
      </button>
        </div>
      </template>
      <p v-if="!visibleRows.length" class="empty">{{ !snapshot ? 'Loading pull requests…' : unavailable.length ? 'Inbox unavailable' : expanded && !readyOnly ? 'No open pull requests' : 'No reviews need you' }}</p>
    </div>
  </aside>
  <Splitter v-model="panelWidth" orientation="vertical" :min="expanded ? 340 : 170" :max="expanded ? 700 : 360" />
</template>

<style scoped>
.review-inbox { flex: none; width: 205px; display: flex; flex-direction: column; background: var(--panel-background); border-right: 1px solid var(--workbench-border); min-height: 0; }
.review-inbox.expanded { width: min(440px, 40vw); }
.refreshing { font-size: 10px; color: var(--muted); }
header { height: 34px; flex: none; display: flex; align-items: center; gap: 5px; padding: 0 9px; border-bottom: 1px solid var(--workbench-border); }
header strong { margin-right: auto; }
header button, .inbox-filters button, .source-warning button { background: transparent; border: 1px solid var(--workbench-border); border-radius: var(--radius-sm); color: inherit; cursor: pointer; padding: 3px 6px; }
.inbox-filters { display: flex; gap: 5px; padding: 7px; }
.inbox-filters button[aria-pressed=true] { background: var(--elevated-background); color: var(--accent); }
.stack-heading { display: flex; align-items: center; gap: 5px; padding: 6px 8px; color: var(--muted-foreground); font-size: 10px; }
.stack-group .inbox-row { padding-left: 15px; }
.group-label { font-size: 10px; padding: 5px 8px; background: var(--elevated-background); color: var(--muted-foreground); }
.row-secondary { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.expanded .row-secondary { flex-direction: row; align-items: center; gap: 6px; }
.expanded .row-reason { flex: none; max-width: 50%; }
.inbox-list { overflow: auto; position: relative; min-height: 0; scrollbar-gutter: stable; }
.inbox-row { width: 100%; display: flex; align-items: flex-start; gap: 7px; text-align: left; padding: 9px 6px 9px 8px; border: 0; border-bottom: 1px solid var(--workbench-border); background: transparent; color: var(--workbench-foreground); font: inherit; cursor: pointer; }
.inbox-row.selected { background: color-mix(in srgb, var(--accent) 17%, var(--panel-background)); }
.inbox-row:hover { background: var(--elevated-background); }
.inbox-row:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.inbox-row :deep(.pr-avatar) { width: 20px; height: 20px; }
.row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.row-title { font-size: 12px; font-weight: 600; line-height: 1.35; white-space: normal; overflow-wrap: anywhere; }
.row-meta { min-width: 0; font-size: 10px; color: var(--muted-foreground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.row-reason { font-size: 10px; color: var(--muted-foreground); height: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.row-reason.ready { color: var(--accent); font-weight: 600; }
.check-mark { width: 12px; flex: none; color: var(--muted-foreground); }
.failed, .source-warning { color: var(--danger); }
.source-warning, .empty { font-size: 11px; margin: 0; padding: 8px; }
</style>
