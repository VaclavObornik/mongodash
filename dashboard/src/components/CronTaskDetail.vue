<script setup lang="ts">
import type { CronTaskRecord } from '@shared/types'
import DetailTime from './DetailTime.vue'

defineProps<{ record: CronTaskRecord }>()
</script>

<template>
  <div class="task-detail">
    <dl>
      <dt>Task ID</dt>
      <dd>{{ record._id }}</dd>
      <dt>Status</dt>
      <dd>{{ record.status }}</dd>
      <dt>Last start</dt>
      <dd><DetailTime :at="record.lastRun?.startedAt" /></dd>
      <dt>Last end</dt>
      <dd><DetailTime :at="record.lastRun?.finishedAt" /></dd>
      <dt>Duration</dt>
      <dd>{{ record.lastRun?.finishedAt ? `${record.lastRun.durationMs} ms` : '-' }}</dd>
    </dl>

    <template v-if="record.lastRun?.error">
      <h4>Last error</h4>
      <pre>{{ record.lastRun.error }}</pre>
    </template>
  </div>
</template>
