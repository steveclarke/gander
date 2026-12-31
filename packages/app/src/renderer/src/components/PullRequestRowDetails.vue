<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Bot, UserRound } from "@lucide/vue";
import type { PrListItem } from "@gander/shared";
import ReviewProgress from "./ReviewProgress.vue";

const props = defineProps<{ pr: PrListItem }>();
const loaded = ref(false);
const failed = ref(false);
const avatarUrl = computed(() => props.pr.owner?.avatarUrl);
watch(avatarUrl, () => {
  loaded.value = false;
  failed.value = false;
});

const name = computed(() => props.pr.owner?.name ?? "Unknown owner");
const ownerLabel = computed(() => {
  const owner = props.pr.owner;
  if (!owner) return "Unknown owner";
  const identity = owner.name === owner.login ? `@${owner.login}` : `${owner.name} (@${owner.login})`;
  return `Owner: ${identity}${owner.isBot ? " (bot)" : ""}`;
});
const initials = computed(() => name.value.split(/\s+/u).slice(0, 2)
  .map((word) => Array.from(word)[0]).join("").toLocaleUpperCase());
</script>

<template>
  <span class="pr-details">
    <span class="pr-title" :title="pr.title">{{ pr.title }}</span>
    <span class="pr-metadata">
      <span class="pr-owner" :title="ownerLabel">
        <span class="sr-only">{{ ownerLabel }}</span>
        <span class="pr-avatar" aria-hidden="true">
          <template v-if="!loaded">
            <Bot v-if="pr.owner?.isBot" :size="11" />
            <UserRound v-else-if="!pr.owner" :size="11" />
            <template v-else>{{ initials }}</template>
          </template>
          <img
            v-if="avatarUrl && !failed"
            :key="avatarUrl"
            :src="avatarUrl"
            alt=""
            :class="{ loaded }"
            loading="lazy"
            referrerpolicy="no-referrer"
            @load="loaded = true"
            @error="failed = true"
          />
        </span>
        <span class="pr-owner-name" dir="auto" aria-hidden="true">{{ name }}</span>
        <Bot v-if="pr.owner?.isBot && loaded" class="pr-bot" :size="12" aria-hidden="true" />
      </span>
      <ReviewProgress v-if="pr.reviewProgress" class="pr-progress" :progress="pr.reviewProgress" />
    </span>
  </span>
</template>

<style scoped>
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.pr-details { container: pr-details / inline-size; display: grid; flex: 1; min-width: 0; gap: 3px; }
.pr-title, .pr-owner-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pr-metadata { display: flex; align-items: center; gap: 3px 5px; min-width: 0; }
/* Review progress can arrive while the pointer is over the files below this row.
   Reserve its line at narrow widths so adding progress cannot move those files. */
.pr-metadata .pr-progress { flex: none; max-width: 100%; overflow: hidden; white-space: nowrap; }
@container pr-details (max-width: 155px) {
  .pr-metadata { display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: 16px 13px; gap: 3px; }
  .pr-metadata .pr-progress { justify-self: end; }
}
.pr-owner {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  color: var(--muted-foreground);
  font-size: 11px;
}
.pr-avatar {
  position: relative;
  display: grid;
  place-items: center;
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  overflow: hidden;
  background: var(--badge-background);
  font-size: 9px;
  font-weight: 600;
}
.pr-avatar img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0;
}
.pr-avatar img.loaded { opacity: 1; }
.pr-bot { flex: none; }
</style>
