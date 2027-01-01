<script setup lang="ts">
import { ArrowLeft, ArrowRight, ChevronDown, GitPullRequest, PanelLeft, PanelRight } from "@lucide/vue";

/**
 * The one fixed place that says which pull request is open and how many wait.
 *
 * VS Code keeps its Command Center here, with Back and Forward beside it; pressing the
 * name opens the same kind of list.
 */
defineProps<{
  project: string | null; title: string | null; reviewKey: string | null; needs: number | null; open: number | null;
  back: string | null; forward: string | null;
  leftOpen: boolean; rightOpen: boolean; hasLeft: boolean; hasRight: boolean; pickerOpen: boolean; integratedTitleBar: boolean;
}>();
const emit = defineEmits<{ pick: []; back: []; forward: []; toggleLeft: []; toggleRight: [] }>();
</script>

<template>
  <header class="top-bar" :class="{ draggable: integratedTitleBar }">
    <span />
    <div class="centre">
      <button type="button" class="icon" :disabled="!back" :aria-label="back ? `Back to ${back} (Alt+Left)` : 'Back'" :title="back ? `Back to ${back} (Alt+Left)` : 'Back'" @click="emit('back')"><ArrowLeft :size="16" /></button>
      <button type="button" class="icon" :disabled="!forward" :aria-label="forward ? `Forward to ${forward} (Alt+Right)` : 'Forward'" :title="forward ? `Forward to ${forward} (Alt+Right)` : 'Forward'" @click="emit('forward')"><ArrowRight :size="16" /></button>
      <button type="button" class="command" :data-inbox-key="reviewKey" aria-haspopup="dialog" :aria-expanded="pickerOpen" title="Switch pull request (Ctrl+E)" @click="emit('pick')">
        <GitPullRequest :size="15" aria-hidden="true" />
        <template v-if="title"><span class="project">{{ project }}</span><span class="title">{{ title }}</span></template>
        <span v-else class="title none">No pull request open</span>
        <span v-if="needs !== null" class="counts"><strong :class="{ none: needs === 0 }">{{ needs }} need{{ needs === 1 ? "s" : "" }} you</strong><span>{{ open }} open</span></span>
        <ChevronDown :size="14" aria-hidden="true" />
      </button>
    </div>
    <div class="layout">
      <button v-if="hasLeft" type="button" class="icon" :aria-pressed="leftOpen" :aria-label="`${leftOpen ? 'Hide' : 'Show'} the left side bar (Ctrl+B)`" :title="`${leftOpen ? 'Hide' : 'Show'} the left side bar (Ctrl+B)`" @click="emit('toggleLeft')"><PanelLeft :size="16" /></button>
      <button v-if="hasRight" type="button" class="icon" :aria-pressed="rightOpen" :aria-label="`${rightOpen ? 'Hide' : 'Show'} the right side bar (Ctrl+Alt+B)`" :title="`${rightOpen ? 'Hide' : 'Show'} the right side bar (Ctrl+Alt+B)`" @click="emit('toggleRight')"><PanelRight :size="16" /></button>
    </div>
  </header>
</template>

<style scoped>
.top-bar { height: 36px; display: grid; grid-template-columns: minmax(80px, 1fr) minmax(0, 860px) minmax(80px, 1fr); align-items: center; background: var(--secondary-panel-background); border-bottom: 1px solid var(--workbench-border); }
.draggable { -webkit-app-region: drag; }
.draggable button { -webkit-app-region: no-drag; }
.centre { display: flex; align-items: center; gap: 2px; min-width: 0; }
.icon { width: 26px; height: 24px; flex: none; display: grid; place-items: center; border: 0; border-radius: var(--radius-sm); background: none; color: var(--muted-foreground); cursor: pointer; }
.icon:hover:not(:disabled) { background: color-mix(in srgb, var(--workbench-foreground) 10%, transparent); color: var(--workbench-foreground); }
.icon:disabled { opacity: .35; cursor: default; }
.layout .icon[aria-pressed="false"] { opacity: .55; }
.command { flex: 1; min-width: 0; height: 26px; margin-left: 4px; padding: 0 8px; display: flex; align-items: center; gap: 8px; border: 1px solid var(--workbench-border); border-radius: var(--radius-md); background: var(--input-background); color: var(--muted-foreground); font: inherit; cursor: pointer; }
.command:hover, .command[aria-expanded="true"] { border-color: var(--faint-foreground); }
.command svg { flex: none; }
.project { flex: none; white-space: nowrap; }
.title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--workbench-foreground); font-weight: 600; }
.title.none { font-weight: 400; color: var(--muted-foreground); }
.counts { flex: none; margin-left: auto; padding-left: 12px; display: flex; gap: 10px; font-size: 12px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.counts strong { font-weight: 600; color: var(--accent); }
.icon:focus-visible, .command:focus-visible { outline: 1px solid var(--accent); outline-offset: 0; }
.layout { display: flex; justify-content: flex-end; gap: 2px; padding-right: 10px; }
.counts strong.none { color: var(--muted-foreground); font-weight: 400; }
</style>
