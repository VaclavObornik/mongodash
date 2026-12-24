<script setup lang="ts">
import DetailTime from './DetailTime.vue'

export interface ShownRun {
  status: 'completed' | 'failed' | 'running' | 'no result'
  at: Date | string
  durationMs?: number
  error?: string | null
}

defineProps<{ runs: ShownRun[] }>()

const badges = {
  completed: { class: 'status-completed' },
  failed: { class: 'status-failed' },
  running: { class: 'status-processing' },
  'no result': { class: 'status-warning', title: 'The process ended, or lost its lock, before it stored the result' }
}
const hasEnded = ({ status }: ShownRun) => status === 'completed' || status === 'failed'
</script>

<template>
  <h4>Last runs</h4>
  <p v-if="runs.length === 0">No run is recorded yet.</p>
  <ol v-else>
    <li v-for="(run, index) in runs" :key="index">
      <span class="status-badge" v-bind="badges[run.status]">{{ run.status }}</span>
      <small v-if="!hasEnded(run)">started </small>
      <DetailTime :at="run.at" />
      <small v-if="run.durationMs !== undefined">, took {{ run.durationMs }} ms</small>
      <pre v-if="run.error">{{ run.error }}</pre>
    </li>
  </ol>
</template>
