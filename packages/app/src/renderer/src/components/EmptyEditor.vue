<script setup lang="ts">
/** What the editor area shows with nothing open: the few keys worth knowing, as VS Code does. */
defineProps<{ opening: boolean }>();
</script>

<template>
  <div class="empty-editor">
    <p v-if="opening" role="status"><span class="spinner spin" />Opening…</p>
    <dl v-else>
      <dt>Choose from the list</dt><dd><kbd>↑</kbd><kbd>↓</kbd><kbd>Enter</kbd></dd>
      <dt>Find a pull request</dt><dd><kbd>Ctrl</kbd><kbd>E</kbd></dd>
      <dt>Go to the list, and back</dt><dd><kbd>Q</kbd></dd>
      <dt>Show every key</dt><dd><kbd>?</kbd></dd>
    </dl>
  </div>
</template>

<style scoped>
.empty-editor { flex: 1; display: grid; place-items: center; color: var(--faint-foreground); user-select: none; }
dl { display: grid; grid-template-columns: auto auto; gap: 12px 18px; margin: 0; }
dt { text-align: right; }
dd { margin: 0; display: flex; gap: 4px; }
kbd { min-width: 20px; height: 20px; padding: 0 5px; border: 1px solid var(--workbench-border); border-bottom-width: 2px; border-radius: 3px; background: var(--panel-background); color: var(--muted-foreground); font: 11px/17px system-ui, sans-serif; text-align: center; }
p { display: flex; align-items: center; gap: 10px; }
.spinner { width: 14px; height: 14px; border: 2px solid var(--workbench-border); border-top-color: var(--faint-foreground); border-radius: 50%; }
</style>
