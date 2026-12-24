<script setup lang="ts">
import { toShownStatus } from '../statuses'

defineProps<{ status: string }>()
</script>

<template>
  <span class="task-status">
    <span class="status-badge" :class="`status-${toShownStatus(status)}`">{{ toShownStatus(status) }}</span>
    <span v-if="status === 'processing_dirty'" class="stat-badge warning" title="The source document changed or the task was retried during this run, so it runs once more afterwards">runs again</span>
  </span>
</template>

<style scoped>
.task-status {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
</style>
