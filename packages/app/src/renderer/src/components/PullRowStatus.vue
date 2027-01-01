<script setup lang="ts">
import { Check, CircleX, Clock, MessageSquare } from "@lucide/vue";
import type { InboxRow } from "../../../inbox.js";
defineProps<{ row: InboxRow }>();
</script>

<template>
  <span class="row-status">
    <span v-if="row.review?.addressedNoteIds.length" class="answers" title="Answered notes"><MessageSquare :size="13" />{{ row.review.addressedNoteIds.length }}</span>
    <span v-if="row.checks === 'FAILURE' || row.checks === 'ERROR'" class="failed" role="img" aria-label="Checks failed" title="Checks failed"><CircleX :size="14" /></span>
    <span v-else-if="row.checks === 'PENDING'" role="img" aria-label="Checks running" title="Checks running"><Clock :size="14" /></span>
    <span v-if="row.progress.finished" class="finished" role="img" aria-label="Review finished" title="Review finished"><Check :size="15" /></span>
    <span v-else-if="row.progress.total !== null" class="progress" title="Files reviewed">{{ row.progress.done }}/{{ row.progress.total }}</span>
  </span>
</template>

<style scoped>
.row-status { flex: none; display: flex; align-items: center; gap: 5px; box-sizing: border-box; height: 18px; color: var(--faint-foreground); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.row-status span { display: inline-flex; align-items: center; gap: 3px; }
.failed { color: var(--danger); }
.finished { color: var(--success); }
.progress, .finished { min-width: 7ch; justify-content: flex-end; }
</style>
