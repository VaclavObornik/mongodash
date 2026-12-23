<script setup lang="ts">
import { computed } from 'vue'
import type { ReactiveTaskRecord } from '@shared/types'
import { formatId, refreshState } from '../store'
import CopyButton from './CopyButton.vue'
import DetailTime from './DetailTime.vue'
import TaskStatus from './TaskStatus.vue'

const props = defineProps<{ record: ReactiveTaskRecord }>()

const collection = computed(() => refreshState.reactiveTasks.value.find(task => task.name === props.record.task)?.collection)
const runs = computed(() => [...(props.record.executionHistory ?? [])].reverse())

const times = computed(() => {
  const { status, nextRunAt, dueAt, startedAt, completedAt, firstErrorAt } = props.record
  return [
    { label: 'First planned for', at: dueAt },
    // While the task runs, `nextRunAt` is the time when its lock expires
    { label: 'Next run', at: status === 'pending' ? nextRunAt : null },
    { label: 'Last start', at: startedAt },
    { label: 'Last completed', at: completedAt },
    { label: 'Failing since', at: firstErrorAt }
  ]
})
</script>

<template>
  <div class="task-detail">
    <dl>
      <dt>Task</dt>
      <dd>{{ record.task }}</dd>
      <dt>Collection</dt>
      <dd>{{ collection ?? '-' }}</dd>
      <dt>Source Doc ID</dt>
      <dd><code>{{ formatId(record.sourceDocId) }}</code> <CopyButton :value="record.sourceDocId" /></dd>
      <dt>Status</dt>
      <dd><TaskStatus :status="record.status" /></dd>
      <dt>Attempts</dt>
      <dd>{{ record.attempts }}</dd>
      <template v-for="{ label, at } in times" :key="label">
        <dt>{{ label }}</dt>
        <dd><DetailTime :at="at" /></dd>
      </template>
    </dl>

    <template v-if="record.lastError">
      <h4>Last error</h4>
      <pre>{{ record.lastError }}</pre>
    </template>

    <h4>Last runs</h4>
    <p v-if="runs.length === 0">No run is recorded yet.</p>
    <ol v-else>
      <li v-for="(run, index) in runs" :key="index">
        <span class="status-badge" :class="`status-${run.status}`">{{ run.status }}</span>
        <DetailTime :at="run.at" /><small>, took {{ run.durationMs }} ms</small>
        <pre v-if="run.error">{{ run.error }}</pre>
      </li>
    </ol>
  </div>
</template>
