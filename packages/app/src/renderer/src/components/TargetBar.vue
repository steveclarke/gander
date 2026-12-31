<script setup lang="ts">
import { computed, ref } from "vue";
import { ChevronDown, FolderGit2, FolderOpen, FolderPlus, GitBranch, GitPullRequest, Trash2, Settings } from "@lucide/vue";
import type { Store } from "../store.js";
import { basename } from "../paths.js";
import { useDismissable } from "../composables/use-dismissable.js";

const props = defineProps<{ store: Store; integratedTitleBar: boolean; inboxMode?: boolean; scope?: string | null; expanded?: boolean }>();
const emit = defineEmits<{
  selectScope: [repoId: string | null];
  toggleInbox: [];
  leaveReview: [];
  selectMode: [mode: "pulls" | "explorer" | "changes" | "settings"];
  selectRepo: [repoId: string];
  selectWorktree: [path: string];
  selectPr: [prNumber: number];
  openFolder: [];
  locateRepo: [repoId: string];
  removeRepo: [repoId: string];
}>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const selectedRepo = computed(() => props.store.repos.find((repo) => repo.repoId === props.store.targetRepoId) ?? null);
const selectedWorktree = computed(() => props.store.worktrees.find((worktree) => worktree.path === props.store.targetWorktreePath) ?? null);
const repoName = computed(() => selectedRepo.value === null ? "Open repository" : basename(selectedRepo.value.repoId));

/**
 * The pull request open on each worktree's branch.
 *
 * A worktree and a pull request are the same piece of work seen from two sides, and the
 * picker is where the reviewer already is when they go looking for one. Without this the
 * branch and its pull request appear unrelated: selecting the branch a pull request is on
 * changes nothing about the pull request list, which reads as the list being wrong.
 */
const prByBranch = computed(() => new Map(props.store.prs.map((pr) => [pr.headRef, pr])));
/** The pull request being reviewed, when it belongs to the repository the bar names. */
const openPr = computed(() => props.store.currentRepoId === props.store.targetRepoId
  ? props.store.view?.pr ?? null
  : null);
const worktreeName = computed(() => selectedWorktree.value?.branch
  ?? (selectedWorktree.value === null ? null : basename(selectedWorktree.value.path))
  ?? null);

defineExpose({ toggle: () => { open.value = !open.value; } });
function close(): void { open.value = false; }
function chooseRepo(repoId: string): void { if (props.inboxMode) emit("selectScope", repoId); else emit("selectRepo", repoId); close(); }
function chooseWorktree(path: string): void { emit("selectWorktree", path); close(); }
function choosePr(prNumber: number): void { emit("selectPr", prNumber); close(); }
function openFolder(): void { emit("openFolder"); close(); }
function locateRepo(repoId: string): void { emit("locateRepo", repoId); close(); }
function removeRepo(repoId: string): void { emit("removeRepo", repoId); close(); }
useDismissable(() => open.value, root, close);
</script>

<template>
  <header ref="root" class="target-bar" :class="{ draggable: integratedTitleBar, 'inbox-mode': inboxMode }">
    <div v-if="integratedTitleBar" class="traffic-space" aria-hidden="true" />
    <button v-if="inboxMode" class="target-trigger" aria-label="Pull Requests" :aria-expanded="expanded" @click="emit('toggleInbox')"><GitPullRequest :size="15" /> {{ expanded ? 'Compact queue' : 'Pull requests' }} <kbd>Q</kbd></button>
    <button v-if="inboxMode" class="settings-trigger" aria-label="Explorer" title="Explorer" @click="emit('selectMode', 'explorer')"><FolderOpen :size="15" /></button>
    <button v-if="inboxMode" class="settings-trigger" aria-label="Current Diff" title="Current Diff" @click="emit('selectMode', 'changes')"><GitBranch :size="15" /></button>
    <div v-if="inboxMode" class="drag-fill" />
    <button
      class="target-trigger"
      type="button"
      :aria-expanded="open"
      aria-controls="target-picker"
      @click="open = !open"
    >
      <FolderGit2 :size="15" />
      <strong>{{ inboxMode ? (scope ? basename(scope) : `All projects (${store.repos.length})`) : repoName }}</strong>
      <template v-if="!inboxMode && openPr">
        <span class="separator">/</span>
        <GitPullRequest :size="14" />
        <span class="worktree-name">#{{ openPr.number }} {{ openPr.title }}</span>
      </template>
      <template v-else-if="!inboxMode && worktreeName">
        <span class="separator">/</span>
        <GitBranch :size="14" />
        <span class="worktree-name">{{ worktreeName }}</span>
      </template>
      <ChevronDown :size="14" class="chevron" />
    </button>
    <span v-if="store.busy" class="target-status" role="status">{{ store.openingPrNumber ? `Opening #${store.openingPrNumber}…` : 'Working…' }}</span>
    <div v-if="!inboxMode" class="drag-fill" />
    <button v-if="inboxMode" class="settings-trigger" aria-label="Editor settings" title="Editor settings" @click="emit('selectMode', 'settings')"><Settings :size="16" /></button>

    <div v-if="open" id="target-picker" class="target-picker">
      <section aria-labelledby="repositories-heading">
        <h2 id="repositories-heading">{{ inboxMode ? "Projects" : "Repositories" }}</h2>
        <button v-if="inboxMode" class="picker-row" @click="emit('selectScope', null); close()"><FolderGit2 :size="15" /> All projects</button>
        <button
          v-for="repo in store.repos"
          :key="repo.repoId"
          class="picker-row"
          :class="{ selected: repo.repoId === (inboxMode ? scope : store.targetRepoId) }"
          type="button"
          :aria-current="repo.repoId === (inboxMode ? scope : store.targetRepoId) ? 'true' : undefined"
          @click="chooseRepo(repo.repoId)"
        >
          <FolderGit2 :size="15" />
          <span>{{ basename(repo.repoId) }}</span>
          <small>{{ repo.repoId }}</small>
        </button>
      </section>

      <section v-if="inboxMode && scope && scope !== store.targetRepoId"><button class="repository-action" @click="emit('selectRepo', scope); close()"><FolderOpen :size="15" /> Open project workspace</button></section>
      <section v-if="store.targetRepoId" aria-labelledby="worktrees-heading">
        <h2 id="worktrees-heading">Worktrees</h2>
        <div v-for="worktree in store.worktrees" :key="worktree.path" class="row-pair">
          <button
            class="picker-row worktree-row"
            :class="{ selected: worktree.path === store.targetWorktreePath }"
            type="button"
            :aria-current="worktree.path === store.targetWorktreePath ? 'true' : undefined"
            @click="chooseWorktree(worktree.path)"
          >
            <GitBranch :size="15" />
            <span>{{ worktree.branch ?? worktree.headSha.slice(0, 8) }}</span>
            <small>{{ worktree.path }}</small>
          </button>
          <button
            v-if="worktree.branch && prByBranch.get(worktree.branch)"
            class="pr-badge"
            type="button"
            :title="`Review #${prByBranch.get(worktree.branch)!.number} ${prByBranch.get(worktree.branch)!.title}`"
            :aria-label="`Review pull request #${prByBranch.get(worktree.branch)!.number} on ${worktree.branch}`"
            @click="choosePr(prByBranch.get(worktree.branch)!.number)"
          >
            <GitPullRequest :size="13" />#{{ prByBranch.get(worktree.branch)!.number }}
          </button>
        </div>
        <p v-if="store.worktrees.length === 0" class="picker-empty">No local worktrees are known for this repository.</p>
      </section>

      <template v-if="inboxMode">
        <button v-if="store.view" class="repository-action" @click="emit('leaveReview'); close()">Leave review</button>
        <button class="repository-action" @click="emit('selectMode', 'explorer'); close()">Explorer</button>
        <button class="repository-action" @click="emit('selectMode', 'changes'); close()">Current diff</button>
        <button class="repository-action" @click="emit('selectMode', 'settings'); close()">Settings</button>
      </template>
      <button class="open-folder" type="button" @click="openFolder">
        <FolderPlus :size="16" />
        Open repository folder…
      </button>
      <template v-if="selectedRepo">
        <button class="repository-action" type="button" @click="locateRepo(selectedRepo.repoId)">
          <FolderOpen :size="16" />
          Locate this repository…
        </button>
        <button class="repository-action danger" type="button" @click="removeRepo(selectedRepo.repoId)">
          <Trash2 :size="16" />
          Remove this repository
        </button>
      </template>
    </div>
  </header>
</template>

<style scoped>
.target-bar { position: relative; z-index: 20; height: 38px; display: flex; align-items: stretch; background: var(--panel-background); border-bottom: 1px solid var(--workbench-border); }
.target-bar.draggable, .drag-fill { -webkit-app-region: drag; }
.traffic-space { width: 78px; flex: none; }
.target-trigger { -webkit-app-region: no-drag; min-width: 180px; max-width: 520px; display: flex; align-items: center; gap: 7px; padding: 0 12px; border: 0; border-right: 1px solid var(--workbench-border); background: var(--input-background); color: var(--muted-foreground); font: inherit; cursor: pointer; }
.target-trigger:hover, .target-trigger[aria-expanded="true"] { background: var(--hover-background); color: var(--workbench-foreground); }
.target-trigger strong { min-width: 0; overflow: hidden; color: var(--workbench-foreground); font-weight: 650; text-overflow: ellipsis; white-space: nowrap; }
.separator { color: var(--faint-foreground); }
.worktree-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chevron { flex: none; margin-left: 2px; }
.target-status { -webkit-app-region: no-drag; align-self: center; margin-left: 10px; color: var(--faint-foreground); font: 10px var(--mono); }
.drag-fill { min-width: 40px; flex: 1; }
.target-trigger:focus-visible, .picker-row:focus-visible, .open-folder:focus-visible, .repository-action:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.target-picker { -webkit-app-region: no-drag; position: absolute; inset-block-start: 37px; inset-inline-start: var(--target-picker-offset, 0); width: min(420px, calc(100vw - 24px)); max-height: min(620px, calc(100vh - 72px)); overflow: auto; padding: 8px 0; border: 1px solid var(--workbench-border); border-radius: 0 0 var(--radius-lg) var(--radius-lg); background: var(--elevated-background); box-shadow: 0 14px 34px rgba(0, 0, 0, .36); }
.draggable .target-picker { --target-picker-offset: 78px; }
.target-picker section + section { margin-top: 7px; padding-top: 7px; border-top: 1px solid var(--workbench-border); }
.target-picker h2 { margin: 0; padding: 5px 12px 4px; color: var(--faint-foreground); font-size: 10px; font-weight: 700; letter-spacing: .55px; text-transform: uppercase; }
.picker-row, .open-folder, .repository-action { width: 100%; display: grid; grid-template-columns: 17px minmax(90px, auto) minmax(0, 1fr); align-items: center; gap: 8px; min-height: 30px; padding: 5px 12px; border: 0; background: none; color: var(--muted-foreground); text-align: left; font: inherit; cursor: pointer; }
.picker-row.selected { background: var(--selection-background); color: var(--workbench-foreground); }
.row-pair { display: flex; align-items: stretch; }
.row-pair .picker-row { flex: 1; min-width: 0; }
.pr-badge { flex: none; display: flex; align-items: center; gap: 4px; margin-right: 8px; padding: 0 7px; border: 1px solid var(--workbench-border); border-radius: var(--radius-md); background: var(--elevated-background); color: var(--muted-foreground); font: 11px var(--mono); cursor: pointer; }
.pr-badge:hover { border-color: var(--accent); color: var(--accent); }
.pr-badge:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.picker-row:hover, .open-folder:hover, .repository-action:hover { background: var(--hover-background); color: var(--workbench-foreground); }
.picker-row small { overflow: hidden; color: var(--faint-foreground); font: 10px var(--mono); text-overflow: ellipsis; white-space: nowrap; }
.picker-row span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.picker-row.selected span { color: var(--workbench-foreground); font-weight: 650; }
.picker-empty { margin: 4px 12px 8px 37px; color: var(--faint-foreground); font-size: 11px; }
.open-folder { grid-template-columns: 17px 1fr; margin-top: 7px; padding-block: 7px; border-top: 1px solid var(--workbench-border); color: var(--accent); }
.repository-action { grid-template-columns: 17px 1fr; }
.repository-action.danger { color: var(--danger); }
.inbox-mode .target-trigger { min-width: 0; border: 0; background: transparent; }
.inbox-mode .target-picker { inset-inline-start: auto; inset-inline-end: 26px; }
.settings-trigger { border: 0; background: transparent; color: var(--muted-foreground); padding: 0 10px; cursor: pointer; -webkit-app-region: no-drag; }
</style>
