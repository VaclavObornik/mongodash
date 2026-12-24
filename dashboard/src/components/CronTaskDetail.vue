<script setup lang="ts">
import { computed } from 'vue'
import type { CronTaskRecord } from '@shared/types'
import DetailTime from './DetailTime.vue'
import LastRuns, { type ShownRun } from './LastRuns.vue'

type CronRun = NonNullable<CronTaskRecord['lastRun']>

// During an upgrade, an instance of 2.x can answer without `lastRuns`
const props = defineProps<{ record: CronTaskRecord & { lastRuns?: CronRun[] } }>()

function getStatus({ finishedAt, error }: CronRun, isNewest: boolean): ShownRun['status'] {
  if (finishedAt) return error ? 'failed' : 'completed'
  return isNewest && props.record.status === 'running' ? 'running' : 'no result'
}

const runs = computed(() => {
  const { lastRun, lastRuns = lastRun ? [lastRun] : [] } = props.record
  return lastRuns.map((run, index) => ({ ...run, at: run.finishedAt ?? run.startedAt, status: getStatus(run, index === 0) }))
})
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

    <LastRuns :runs="runs" />
  </div>
</template>
