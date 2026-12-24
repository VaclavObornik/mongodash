<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
import { api } from '../api'
import { refreshState, refreshAfterAction, formatDateTime } from '../store'
import { queryText, useList } from '../useList'
import { useDetail } from '../useDetail'
import { showError, showSuccess } from '../notices'
import type { CronTaskRecord, GetCronTasksResponse } from '@shared/types'
import ActionButton from '../components/ActionButton.vue'
import CronTaskDetail from '../components/CronTaskDetail.vue'
import DetailDialog from '../components/DetailDialog.vue'
import LiveTimeAgo from '../components/LiveTimeAgo.vue'

const filter = ref('')
const now = ref(Date.now())
let nowIntervalId: ReturnType<typeof setInterval> | null = null

const list = useList<GetCronTasksResponse>({
  routeName: 'cron',
  readFilters: (query) => {
    filter.value = queryText(query.filter)
  },
  writeFilters: () => ({ filter: filter.value }),
  request: (range, filters) => api.cron.list({ ...range, ...filters })
})
const { items, page, maxPage, paginationInfo, loading, loadError, isStale, goToPage, applyFilters, applyFiltersSoon, selected, select, linkTo } = list

const DETAIL_PAGE_SIZE = 500

// The API has no lookup by id: its filter finds every id that contains the text.
async function findTask(id: string) {
  for (let skip = 0; ; skip += DETAIL_PAGE_SIZE) {
    const { items, total } = await api.cron.list({ filter: id, limit: DETAIL_PAGE_SIZE, skip })
    const task = items.find(item => item._id === id)
    if (task || items.length === 0 || skip + items.length >= total) return task
  }
}

const { detail, detailLoading, detailError, reloadDetail, openFromRow } = useDetail<CronTaskRecord>(list, findTask)

async function triggerTask(id: string) {
  try {
    await api.cron.trigger({ taskId: id })
    showSuccess(`Triggered the task ${id}`)
    refreshAfterAction()
  } catch (err) {
    showError(`Failed to trigger the task ${id}`, err)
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

onMounted(() => {
  nowIntervalId = setInterval(() => { now.value = Date.now() }, 100)
})

onUnmounted(() => {
  if (nowIntervalId) clearInterval(nowIntervalId)
})
</script>

<template>
  <div class="card">
    <div v-if="loading" class="load-bar"></div>
    <div v-if="loadError" class="load-error" role="alert"><strong>Failed to load the cron tasks.</strong> {{ loadError }}</div>

    <div class="table-responsive">
      <table class="list-table">
        <thead>
          <tr>
            <th style="width: 25%;">
              Task ID
              <div style="margin-top: 4px" class="filter-input-wrapper">
                 <input type="text" v-model="filter" placeholder="Search ID..." class="filter-input" @input="applyFiltersSoon">
                 <button v-if="filter" class="filter-clear-btn" @click="filter = ''; applyFilters()" title="Clear">&times;</button>
              </div>
            </th>
            <th style="width: 15%;">Status</th>
            <th style="width: 20%;">Next Run</th>
            <th>Last Run Status</th>
            <th class="actions-cell" style="width: 130px;">Actions</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="items.length === 0">
            <td colspan="5" style="text-align: center; color: var(--text-secondary);">{{ loading ? 'Loading…' : loadError ? 'No data' : 'No tasks found' }}</td>
          </tr>
          <tr v-for="item in items" :key="item._id" class="clickable" @click="openFromRow($event, item._id)">
            <td>
              <div class="id-cell">
                <router-link class="detail-link clamped" aria-current="false" :to="linkTo(item._id)" replace :title="item._id"><strong>{{ item._id }}</strong></router-link>
                <span v-if="!item.isRegistered" title="Not registered on this instance">⚠️</span>
              </div>
            </td>
            <td>
              <span class="status-badge" :class="getStatusClass(item)">{{ item.status }}</span>
            </td>
            <td class="next-run-cell">
              <span v-if="isRunning(item)" class="text-secondary">Running now</span>
              <span v-else-if="item.status === 'scheduled'" class="text-secondary">Scheduled to run now</span>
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
                  <div class="clamped">{{ item.lastRun.error }}</div>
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
              <ActionButton :action="() => triggerTask(item._id)" :disabled="isRunning(item) || isStale">Run Now</ActionButton>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="pagination">
      <span>{{ paginationInfo }}</span>
      <div style="display:flex; gap: 8px;">
        <button class="btn btn-secondary" @click="goToPage(page - 1)" :disabled="page === 0">Previous</button>
        <button class="btn btn-secondary" @click="goToPage(page + 1)" :disabled="page >= maxPage">Next</button>
      </div>
    </div>

    <DetailDialog
      v-if="selected"
      title="Cron Task Details"
      :has-data="detail !== undefined"
      :loading="detailLoading"
      :load-error="detailError"
      @close="select('')"
      @retry="reloadDetail"
    >
      <template v-if="detail" #actions>
        <ActionButton :action="() => triggerTask(selected)" :disabled="isRunning(detail)">Run Now</ActionButton>
      </template>
      <CronTaskDetail v-if="detail" :record="detail" />
    </DetailDialog>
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
