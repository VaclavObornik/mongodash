<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api } from '../api'
import { refreshState, refreshAll, formatDateTime } from '../store'
import { useLoader } from '../useLoader'
import type { CronTaskRecord } from '@shared/types'
import LiveTimeAgo from '../components/LiveTimeAgo.vue'

const items = ref<CronTaskRecord[]>([])
const total = ref(0)
const filter = ref('')
const now = ref(Date.now())
let nowIntervalId: ReturnType<typeof setInterval> | null = null

function debounce(fn: Function, delay: number) {
  let timeout: ReturnType<typeof setTimeout>
  return (...args: any[]) => {
    clearTimeout(timeout)
    timeout = setTimeout(() => fn(...args), delay)
  }
}

const route = useRoute()
const router = useRouter()

const pagination = ref({ page: 0, limit: 20 })

// keep-alive leaves this view running after navigation, when the URL belongs to another view
const ownsUrl = () => route.name === 'cron'

function updateUrlFromFilter() {
  if (!ownsUrl()) return
  const query: Record<string, string> = {}
  if (filter.value) query.filter = filter.value
  // Only update if different to avoid loop
  if ((filter.value || '') !== (route.query.filter || '')) {
    router.replace({ query })
  }
}

const paginationInfo = computed(() => {
  if (total.value === 0) return 'Showing 0-0 of 0'
  const start = pagination.value.page * pagination.value.limit + 1
  const end = Math.min((pagination.value.page + 1) * pagination.value.limit, total.value)
  return `Showing ${start}-${end} of ${total.value}`
})
const maxPage = computed(() => Math.max(Math.ceil(total.value / pagination.value.limit) - 1, 0))

const { loading, loadError, load: loadData } = useLoader(
  () => api.cron.list({
    limit: pagination.value.limit,
    skip: pagination.value.page * pagination.value.limit,
    filter: filter.value || undefined
  }),
  (res) => {
    items.value = res.items
    total.value = res.total
    // Update URL to reflect current filter
    updateUrlFromFilter()

    if (pagination.value.page > maxPage.value) {
      pagination.value.page = maxPage.value
      loadData()
    }
  }
)

function applyFilter() {
  pagination.value.page = 0
  loadData()
}

const debouncedApplyFilter = debounce(applyFilter, 500)

watch([() => route.name, () => route.query.filter], () => {
  if (!ownsUrl()) return
  filter.value = (route.query.filter as string) || ''
  applyFilter()
}, { immediate: true })

async function triggerTask(id: string) {
  try {
    await api.cron.trigger({ taskId: id })
    refreshAll()
  } catch (err) {
    console.error(err)
    alert(`Failed to trigger task: ${(err as Error).message}`)
  }
}

const isRunning = (item: CronTaskRecord) => item.status === 'running' || item.status === 'locked'

function getStatusClass(item: CronTaskRecord) {
  if (isRunning(item)) return 'status-processing'
  if (item.status === 'failed') return 'status-failed'
  return 'status-pending'
}

function isOverdue(nextRunAt: string | Date) {
  return new Date(nextRunAt).getTime() <= now.value
}

function getCountdownProgress(nextRunAt: string | Date) {
  const nextRunMs = new Date(nextRunAt).getTime()
  const timeLeft = nextRunMs - now.value
  if (timeLeft <= 0) return 100 // Overdue
  if (timeLeft >= 10000) return 0 // More than 10s away
  return ((10000 - timeLeft) / 10000) * 100 // 0-100% in last 10 seconds
}

function prevPage() {
  if (pagination.value.page > 0) {
    pagination.value.page--
    loadData()
  }
}

function nextPage() {
  if (pagination.value.page < maxPage.value) {
    pagination.value.page++
    loadData()
  }
}

watch(() => refreshState.trigger.value, () => {
    loadData('refresh')
})

watch(() => refreshState.backgroundTrigger.value, () => {
    loadData('background')
})

onMounted(() => {
  nowIntervalId = setInterval(() => { now.value = Date.now() }, 100)
})

onUnmounted(() => {
  if (nowIntervalId) clearInterval(nowIntervalId)
})
</script>

<template>
  <div class="card">
    <div v-if="loadError" class="load-error" role="alert"><strong>Failed to load the cron tasks.</strong> {{ loadError }}</div>

    <div class="table-responsive">
      <table>
        <thead>
          <tr>
            <th style="min-width: 140px; padding: 8px 4px;">
              Task ID
              <div style="margin-top: 4px" class="filter-input-wrapper">
                 <input type="text" v-model="filter" placeholder="Search ID..." class="filter-input" @input="debouncedApplyFilter">
                 <button v-if="filter" class="filter-clear-btn" @click="filter = ''; applyFilter()" title="Clear">&times;</button>
              </div>
            </th>
            <th style="min-width: 100px;">Status</th>
            <th style="white-space: nowrap">Next Run</th>
            <th style="min-width: 180px;">Last Run Status</th>
            <th class="actions-cell" style="text-align: left; min-width: 80px;">Actions</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="items.length === 0">
            <td colspan="5" style="text-align: center; color: var(--text-secondary);">{{ loading ? 'Loading…' : loadError ? 'No data' : 'No tasks found' }}</td>
          </tr>
          <tr v-for="item in items" :key="item._id">
            <td>
              <strong>{{ item._id }}</strong>
              <span v-if="!item.isRegistered" title="Not registered on this instance"> ⚠️</span>
            </td>
            <td>
              <span class="status-badge" :class="getStatusClass(item)">{{ item.status }}</span>
            </td>
            <td class="next-run-cell">
              <span v-if="isRunning(item)" class="text-secondary">Running now</span>
              <template v-else>
                <div v-if="isOverdue(item.nextRunAt)" class="overdue-text">Should run already</div>
                <div v-else>{{ formatDateTime(item.nextRunAt) }} <small class="text-secondary">{{ refreshState.timezoneSuffix.value }}</small></div>
                <small v-if="!isOverdue(item.nextRunAt)" class="text-secondary"><LiveTimeAgo :date="item.nextRunAt" /></small>
                <div class="next-run-progress" v-if="getCountdownProgress(item.nextRunAt) > 0">
                  <div class="next-run-progress-bar" :style="{ width: getCountdownProgress(item.nextRunAt) + '%' }"></div>
                </div>
              </template>
            </td>
            <td>
              <div v-if="item.lastRun" style="font-size:12px">
                <div v-if="!item.lastRun.finishedAt">
                  Started: {{ formatDateTime(item.lastRun.startedAt) }} <small class="text-secondary">{{ refreshState.timezoneSuffix.value }}</small>
                  <div class="text-secondary"><LiveTimeAgo :date="item.lastRun.startedAt" /></div>
                </div>
                <div v-else-if="item.lastRun.error" class="error-text" :title="item.lastRun.error">
                  Failed at {{ formatDateTime(item.lastRun.finishedAt) }} <small class="text-secondary">{{ refreshState.timezoneSuffix.value }}</small>
                  <div class="text-secondary"><LiveTimeAgo :date="item.lastRun.finishedAt" /></div>
                  <div>{{ item.lastRun.error }}</div>
                </div>
                <div v-else>
                  Success: {{ formatDateTime(item.lastRun.finishedAt) }} <small class="text-secondary">{{ refreshState.timezoneSuffix.value }}</small>
                  <div class="text-secondary"><LiveTimeAgo :date="item.lastRun.finishedAt" /></div>
                  <div class="text-secondary text-xs">Duration: {{ item.lastRun.durationMs }}ms</div>
                </div>
              </div>
              <span v-else class="text-secondary">Never run</span>
            </td>
            <td class="actions-cell">
              <button class="btn btn-secondary" style="white-space: nowrap;" @click="triggerTask(item._id)" :disabled="isRunning(item)">Run Now</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="pagination">
      <span>{{ paginationInfo }}</span>
      <div style="display:flex; gap: 8px;">
        <button class="btn btn-secondary" @click="prevPage" :disabled="pagination.page === 0 || loading">Previous</button>
        <button class="btn btn-secondary" @click="nextPage" :disabled="pagination.page >= maxPage || loading">Next</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.text-secondary { color: var(--text-secondary); }

.next-run-cell {
  position: relative;
}

.overdue-text {
  color: var(--warning-color);
  font-weight: 500;
}

.next-run-progress {
  height: 2px;
  background: transparent;
  margin-top: 4px;
}

.next-run-progress-bar {
  height: 100%;
  background: #d1d5db; /* Light gray */
  transition: width 0.1s linear;
}

.table-responsive {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}

.filter-input-wrapper {
  position: relative;
  display: flex;
  align-items: center;
}

.filter-input {
  width: 100%;
  box-sizing: border-box;
  font-weight: normal;
  padding: 4px 24px 4px 6px;
  font-size: 12px;
  border: 1px solid var(--border-color);
  border-radius: 4px;
}

.filter-clear-btn {
  position: absolute;
  right: 4px;
  background: none;
  border: none;
  color: #9ca3af;
  font-size: 14px;
  cursor: pointer;
  padding: 0 4px;
  line-height: 1;
}

.filter-clear-btn:hover {
  color: #6b7280;
}
</style>
