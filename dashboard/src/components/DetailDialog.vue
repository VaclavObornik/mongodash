<script setup lang="ts">
import ModalDialog from './ModalDialog.vue'

defineProps<{ title: string; hasData: boolean; loading: boolean; loadError: string }>()
const emit = defineEmits<{ close: []; retry: [] }>()
</script>

<template>
  <ModalDialog :title="title" @close="emit('close')">
    <div v-if="loadError" class="load-error detail-error" role="alert">
      <div><strong>{{ hasData ? 'This data can be old. The current data was not loaded.' : 'Failed to load the details.' }}</strong> {{ loadError }}</div>
      <button type="button" class="btn btn-secondary" :disabled="loading" @click="emit('retry')">Try again</button>
    </div>
    <template v-if="hasData">
      <div class="detail-actions"><slot name="actions" /></div>
      <slot />
    </template>
    <p v-else-if="loading">Loading…</p>
    <p v-else-if="!loadError">This task does not exist.</p>
  </ModalDialog>
</template>

<style scoped>
.detail-error {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 20px;
  overflow-wrap: anywhere;
}

.btn { white-space: nowrap; }

.detail-actions {
  display: flex;
  justify-content: flex-end;
  margin-bottom: 12px;
}
</style>
