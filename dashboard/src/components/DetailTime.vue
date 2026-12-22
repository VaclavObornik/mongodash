<script setup lang="ts">
import { formatDateTime, refreshState } from '../store'
import LiveTimeAgo from './LiveTimeAgo.vue'

defineProps<{ at?: Date | string | null }>()
</script>

<template>
  <span v-if="at">{{ formatDateTime(at) }} <small>{{ refreshState.timezoneSuffix.value }}, <LiveTimeAgo :date="at" /></small></span>
  <span v-else>-</span>
</template>
