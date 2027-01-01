<script setup lang="ts">
defineProps<{ number: number }>();
</script>

<template>
  <span class="pull-request-number">#{{ number }}</span>
</template>

<style scoped>
.pull-request-number { color: var(--accent); font-weight: 600; }
</style>
