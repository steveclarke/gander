<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Bot, UserRound } from "@lucide/vue";
import type { PrOwner } from "@gander/shared";
const props = defineProps<{ owner: PrOwner | null }>();
const loaded = ref(false);
const failed = ref(false);
const avatarUrl = computed(() => props.owner?.avatarUrl);
watch(avatarUrl, () => { loaded.value = false; failed.value = false; });
const initials = computed(() => (props.owner?.name ?? "").split(/\s+/u).slice(0, 2).map(word => Array.from(word)[0]).join("").toLocaleUpperCase());
</script>
<template>
  <span class="pr-avatar" aria-hidden="true" :title="owner?.name ?? 'Unknown'">
    <template v-if="!loaded">
      <Bot v-if="owner?.isBot" :size="11" />
      <UserRound v-else-if="!owner" :size="11" />
      <template v-else>{{ initials }}</template>
    </template>
    <img v-if="avatarUrl && !failed" :key="avatarUrl" :src="avatarUrl" alt="" :class="{ loaded }" loading="lazy" referrerpolicy="no-referrer" @load="loaded = true" @error="failed = true" />
  </span>
</template>
<style scoped>
.pr-avatar { position: relative; display: grid; place-items: center; flex: none; width: 16px; height: 16px; border-radius: 50%; overflow: hidden; background: var(--badge-background); font-size: 9px; font-weight: 600; }
.pr-avatar img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; opacity: 0; }
.pr-avatar img.loaded { opacity: 1; }
</style>
