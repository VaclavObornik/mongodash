<script setup lang="ts">
import { ref, reactive, computed, onDeactivated } from 'vue'
import { api } from '../api'
import { refreshState, refreshAfterAction, formatDateTime, formatId } from '../store'
import { statusGroups, statusOptions, toShownStatus, toShownStatuses, toStoredStatuses } from '../statuses'
import { queryText, useList, withoutBlanks, type UrlFilters } from '../useList'
import { useDetail } from '../useDetail'
import { showError, showSuccess } from '../notices'
import type { FacetStats, GetReactiveTasksResponse, ReactiveTaskRecord } from '@shared/types'
import ActionButton from '../components/ActionButton.vue'
import CopyButton from '../components/CopyButton.vue'
import DetailDialog from '../components/DetailDialog.vue'
import LiveTimeAgo from '../components/LiveTimeAgo.vue'
import ModalDialog from '../components/ModalDialog.vue'
import ReactiveTaskDetail from '../components/ReactiveTaskDetail.vue'
import TaskStatus from '../components/TaskStatus.vue'

const stats = ref<FacetStats>({ statuses: [], errorCount: 0 })

const filters = reactive({
  task: '',
  collection: '',
  statuses: [] as string[],
  errorMessage: '',
  hasError: false,
  sourceDocId: ''
})

const writeFilters = () => ({
  task: filters.task,
  collection: filters.collection,
  status: filters.statuses.join(','),
  sourceDocId: filters.sourceDocId,
  errorMessage: filters.errorMessage,
  hasError: filters.hasError ? 'true' : ''
})

const toApiFilter = ({ status, ...others }: UrlFilters): UrlFilters => ({ ...others, ...(status && { status: toStoredStatuses(status) }) })

// The retry also takes a text that the table does not use yet. Its confirmation shows the filter and the count
const activeFilter = computed(() => toApiFilter(withoutBlanks(writeFilters())))

const hasActiveFilters = computed<boolean>(() => Object.keys(activeFilter.value).length > 0)

const list = useList<GetReactiveTasksResponse>({
  routeName: 'reactive',
  readFilters: (query) => {
    filters.task = queryText(query.task)
    filters.collection = queryText(query.collection)
    filters.statuses = toShownStatuses([query.status].flat().join(','))
    filters.sourceDocId = queryText(query.sourceDocId)
    filters.errorMessage = queryText(query.errorMessage)
    filters.hasError = queryText(query.hasError) === 'true'
  },
  writeFilters,
  request: (range, urlFilters) => api.reactive.list({ ...range, ...toApiFilter(urlFilters) }),
  onLoaded: (response) => {
    stats.value = response.stats
  }
})
const { items, page, maxPage, paginationInfo, loading, loadError, isStale, goToPage, applyFilters, applyFiltersSoon, selected, select, linkTo } = list

function toggleStatus(status: string) {
  filters.statuses = filters.statuses.includes(status) ? filters.statuses.filter(selected => selected !== status) : [...filters.statuses, status]
  applyFilters()
}

function toggleHasError() {
  filters.hasError = !filters.hasError
  applyFilters()
}

interface ShownFilter {
  label: string
  value: string
  unknown?: boolean
  clear: () => void
}

const shownFilters = computed(() => ([
  { label: 'Task', value: filters.task, clear: () => (filters.task = '') },
  { label: 'Collection', value: filters.collection, clear: () => (filters.collection = '') },
  ...filters.statuses.map(status => ({
    label: status in statusGroups ? 'Status' : 'Unknown status',
    value: status,
    unknown: !(status in statusGroups),
    clear: () => (filters.statuses = filters.statuses.filter(selected => selected !== status))
  })),
  { label: 'Source Doc ID', value: filters.sourceDocId, clear: () => (filters.sourceDocId = '') },
  { label: 'Error contains', value: filters.errorMessage, clear: () => (filters.errorMessage = '') },
  { label: 'Has error', value: filters.hasError ? 'yes' : '', clear: () => (filters.hasError = false) }
] as ShownFilter[]).filter(({ value }) => value))

const filterBar = ref<HTMLElement>()

function clearFilters(cleared: ShownFilter[]) {
  cleared.forEach(({ clear }) => clear())
  applyFilters()
  // The clicked button disappears, and the keyboard focus with it
  filterBar.value?.focus()
}

const { detail, detailLoading, detailError, reloadDetail, openFromRow } = useDetail<ReactiveTaskRecord>(list, async (id) => (await api.reactive.list({ _id: id, limit: 1 })).items[0])

const retryConfirmation = ref<{ filter: typeof activeFilter.value; retryAll: boolean; total: number } | null>(null)

let lastCount = 0

// keep-alive would show the question again after the return
onDeactivated(() => {
  lastCount++
  retryConfirmation.value = null
})

async function openRetryModal() {
  const count = ++lastCount
  const filter = activeFilter.value
  const retryAll = !hasActiveFilters.value
  try {
    // Not `total`: the table may still show the previous filter
    const matching = await api.reactive.list({ ...filter, limit: 1 })
    if (count === lastCount) retryConfirmation.value = { filter, retryAll, total: matching.total }
  } catch (err) {
    if (count === lastCount) showError('Failed to count the tasks', err)
  }
}

async function confirmRetryTasks() {
  if (!retryConfirmation.value) return
  const { filter, retryAll } = retryConfirmation.value
  retryConfirmation.value = null
  try {
    const res = await api.reactive.retry(retryAll ? { all: true } : filter)
    showSuccess(`Retry triggered for ${res.modifiedCount} ${res.modifiedCount === 1 ? 'task' : 'tasks'}`)
    refreshAfterAction()
  } catch (err) {
    showError('Failed to trigger retry', err)
  }
}

async function retrySingle({ task, _id, sourceDocId }: ReactiveTaskRecord) {
    const name = `${task} (${formatId(sourceDocId)})`
    try {
        const { modifiedCount } = await api.reactive.retry({ task, _id: String(_id) })
        if (modifiedCount === 0) showError('Failed to trigger retry', new Error(`The task ${name} does not exist any more.`))
        else showSuccess(`Retry triggered for ${name}`)
        refreshAfterAction()
    } catch (err) {
        showError('Failed to trigger retry', err)
    }
}

function getStatusCount(status: string) {
  return stats.value.statuses.filter(x => toShownStatus(x._id) === status).reduce((sum, x) => sum + x.count, 0)
}
</script>

<template>
  <div class="card" style="min-height: 400px;">
    <div v-if="loading" class="load-bar"></div>

    <div ref="filterBar" class="filter-bar" role="group" aria-label="Active filters" tabindex="-1">
      <span>Filters:</span>
      <span v-if="shownFilters.length === 0">none</span>
      <button
        v-for="filter in shownFilters"
        :key="filter.label + filter.value"
        type="button"
        class="filter-chip"
        :class="{ unknown: filter.unknown }"
        :title="filter.unknown ? 'No task has this status. Remove this filter' : 'Remove this filter'"
        @click="clearFilters([filter])"
      >
        {{ filter.label }}: <strong>{{ filter.value }}</strong> <span aria-hidden="true">&times;</span>
      </button>
      <button v-if="shownFilters.length > 1" type="button" class="filter-clear-all" @click="clearFilters(shownFilters)">Clear all</button>
    </div>

    <div v-if="loadError" class="load-error" role="alert"><strong>Failed to load the tasks.</strong> {{ loadError }}</div>

    <!-- Table -->
    <div class="table-responsive">
      <table class="list-table">
        <thead>
          <tr>
            <th v-if="!filters.task" style="width: 20%;">Task Name</th>
            <th style="width: 17%;">
              Source Doc ID
              <div style="margin-top: 4px" class="filter-input-wrapper">
                 <input type="text" v-model="filters.sourceDocId" @input="applyFiltersSoon" placeholder="Search ID..." class="filter-input">
                 <button v-if="filters.sourceDocId" class="filter-clear-btn" @click="filters.sourceDocId = ''; applyFilters()" title="Clear">&times;</button>
              </div>
            </th>
            <th style="width: 15%;">
               Status
               <div style="margin-top: 4px; display: flex; flex-wrap: wrap; gap: 4px;">
                  <button
                    v-for="status in statusOptions"
                    :key="status"
                    type="button"
                    class="status-badge filter-toggle"
                    :class="'status-' + status"
                    :aria-pressed="filters.statuses.includes(status)"
                    @click="toggleStatus(status)"
                  >{{ status }} <span style="opacity:0.8; font-size: 0.9em; margin-left: 2px;">{{ getStatusCount(status) }}</span></button>
               </div>
            </th>
            <th style="width: 14%;">Next Run</th>
            <th>
              Last Run Status
              <div style="margin-top: 4px; display: flex; flex-direction: column; gap: 6px;">
                 <div class="filter-input-wrapper">
                   <input type="text" v-model="filters.errorMessage" placeholder="Filter error..." class="filter-input" @input="applyFiltersSoon">
                   <button v-if="filters.errorMessage" class="filter-clear-btn" @click="filters.errorMessage = ''; applyFilters()" title="Clear">&times;</button>
                 </div>
                 <button type="button" class="status-badge filter-toggle status-warning" :aria-pressed="filters.hasError" @click="toggleHasError">has error ({{ stats.errorCount }})</button>
              </div>
            </th>
            <th class="actions-cell" style="width: 110px;">
               Actions
               <div style="margin-top: 4px; display: flex; justify-content: flex-start;">
                 <button class="btn btn-danger btn-action" @click="openRetryModal">
                   {{ hasActiveFilters ? 'Retry Matching' : 'Retry All' }}
                 </button>
               </div>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="items.length === 0">
            <td :colspan="filters.task ? 5 : 6" style="text-align: center; color: var(--text-secondary);">{{ loading ? 'Loading…' : loadError ? 'No data' : 'No tasks found' }}</td>
          </tr>
          <tr v-for="item in items" :key="String(item._id)" class="clickable" @click="openFromRow($event, String(item._id))">
            <td v-if="!filters.task">
              <strong>{{ item.task }}</strong><br>
              <small class="text-secondary" style="white-space: nowrap;">#{{ String(item._id).substring(0,8) }}...</small>
            </td>
            <td>
              <div class="id-cell">
                <router-link class="detail-link clamped" aria-current="false" :to="linkTo(String(item._id))" replace :title="formatId(item.sourceDocId)"><code>{{ formatId(item.sourceDocId) }}</code></router-link>
                <CopyButton :value="item.sourceDocId" />
              </div>
            </td>
            <td>
              <TaskStatus :status="item.status" />
              <div class="attempts">{{ item.attempts }} {{ item.attempts === 1 ? 'attempt' : 'attempts' }}</div>
            </td>
            <td>
              <div style="font-size:12px">
                <div v-if="item.status === 'pending'">
                   <div>{{ item.nextRunAt ? formatDateTime(item.nextRunAt) : '-' }} <small class="text-secondary">{{ refreshState.timezoneSuffix.value }}</small></div>
                   <small class="text-secondary" v-if="item.nextRunAt"><LiveTimeAgo :date="item.nextRunAt" /></small>
                </div>
                <span v-else class="text-secondary">{{ toShownStatus(item.status) === 'processing' ? 'Running now' : '-' }}</span>
              </div>
            </td>
            <td>
              <div style="font-size:12px">
                <div v-if="item.lastError" class="error-text" :title="String(item.lastError)">
                  Error {{ item.lastFinalizedAt ? 'at ' + formatDateTime(item.lastFinalizedAt) : '' }} <small class="text-secondary">{{ refreshState.timezoneSuffix.value }}</small>
                  <div v-if="item.lastFinalizedAt" class="text-secondary"><LiveTimeAgo :date="item.lastFinalizedAt" /></div>
                  <div class="clamped">{{ item.lastError }}</div>
                </div>
                <div v-if="item.lastSuccess">
                  <span>Last success: {{ formatDateTime(item.lastSuccess.at) }} <small class="text-secondary">{{ refreshState.timezoneSuffix.value }}</small></span>
                  <div class="text-secondary" style="display: flex; flex-wrap: wrap; justify-content: space-between; column-gap: 8px;"><LiveTimeAgo :date="item.lastSuccess.at" /><span class="text-xs" title="Duration">{{ item.lastSuccess.durationMs }}ms</span></div>
                </div>
                <div v-else-if="item.lastError" class="text-secondary">
                  No success yet
                </div>
                <div v-if="!item.lastSuccess && !item.lastError" class="text-secondary">
                   Never run
                </div>
              </div>
            </td>
            <td class="actions-cell">
              <ActionButton class="btn-action" :action="() => retrySingle(item)" :disabled="isStale">Retry now</ActionButton>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Pagination -->
    <div class="pagination">
      <span>{{ paginationInfo }}</span>
      <div style="display:flex; gap: 8px;">
        <button class="btn btn-secondary" @click="goToPage(page - 1)" :disabled="page === 0">Previous</button>
        <button class="btn btn-secondary" @click="goToPage(page + 1)" :disabled="page >= maxPage">Next</button>
      </div>
    </div>

    <DetailDialog
      v-if="selected"
      title="Task Details"
      :has-data="detail !== undefined"
      :loading="detailLoading"
      :load-error="detailError"
      @close="select('')"
      @retry="reloadDetail"
    >
      <template v-if="detail" #actions>
        <ActionButton :action="() => retrySingle(detail!)">Retry now</ActionButton>
      </template>
      <ReactiveTaskDetail v-if="detail" :record="detail" />
    </DetailDialog>

    <!-- Retry Confirmation Modal -->
    <ModalDialog v-if="retryConfirmation" :title="retryConfirmation.retryAll ? 'Retry All Tasks' : 'Confirm Retry'" @close="retryConfirmation = null">
          <template v-if="retryConfirmation.retryAll">
            <p>No filter is selected. <strong>Every reactive task will run again, including the completed ones.</strong> This cannot be undone.</p>
            <p style="margin-top: 12px;">Tasks to retry: <strong>{{ retryConfirmation.total }}</strong></p>
          </template>
          <template v-else>
            <p>Are you sure you want to retry all tasks matching the current filter?</p>
            <div class="filter-summary">
               <div v-if="retryConfirmation.filter.task"><strong>Task:</strong> {{ retryConfirmation.filter.task }}</div>
               <div v-if="retryConfirmation.filter.collection"><strong>Collection:</strong> {{ retryConfirmation.filter.collection }}</div>
               <div v-if="retryConfirmation.filter.status"><strong>Statuses:</strong> {{ toShownStatuses(retryConfirmation.filter.status).join(', ') }}</div>
               <div v-if="retryConfirmation.filter.sourceDocId"><strong>Source IDs:</strong> {{ retryConfirmation.filter.sourceDocId }}</div>
               <div v-if="retryConfirmation.filter.errorMessage"><strong>Error Message:</strong> "{{ retryConfirmation.filter.errorMessage }}"</div>
               <div v-if="retryConfirmation.filter.hasError"><strong>Has Error:</strong> Yes</div>
            </div>
            <p style="margin-top: 12px;">Matching tasks: <strong>{{ retryConfirmation.total }}</strong></p>
          </template>
          <div class="modal-actions" style="display:flex; justify-content: flex-end; gap: 12px; margin-top: 20px;">
            <button class="btn btn-secondary" autofocus @click="retryConfirmation = null">Cancel</button>
            <button class="btn btn-danger" @click="confirmRetryTasks">{{ retryConfirmation.retryAll ? 'Retry all tasks' : 'Retry now' }}</button>
          </div>
    </ModalDialog>
  </div>
</template>

<style scoped>
.text-secondary { color: var(--text-secondary); }

.filter-toggle {
  border: none;
  font-family: inherit;
  font-size: 11px;
  padding: 2px 6px;
  justify-content: center;
  cursor: pointer;
  opacity: 0.5;
  transition: opacity 0.15s;
}

.filter-toggle:hover,
.filter-toggle:focus-visible,
.filter-toggle[aria-pressed="true"] {
  opacity: 1;
}

.filter-toggle[aria-pressed="true"] {
  box-shadow: 0 0 0 2px var(--primary-color);
}

.filter-toggle:focus-visible {
  outline-color: var(--text-primary);
  outline-offset: 3px;
}

.filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-height: 26px;
  padding: 10px 16px;
  font-size: 13px;
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border-color);
  outline: none;
}

.filter-summary {
  margin-top: 12px;
  padding: 12px;
  font-size: 13px;
  overflow-wrap: anywhere;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 6px;
}

.filter-chip {
  padding: 2px 10px;
  font: inherit;
  color: var(--text-primary);
  background: #eff6ff;
  border: 1px solid #dbeafe;
  border-radius: 9999px;
  cursor: pointer;
  overflow-wrap: anywhere;
}

.filter-chip:hover { border-color: var(--primary-color); }

.filter-chip.unknown {
  background: #ffedd5;
  border-color: #fdba74;
}

.filter-clear-all {
  padding: 2px 4px;
  font: inherit;
  color: var(--primary-color);
  background: none;
  border: none;
  cursor: pointer;
}

.table-responsive {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}

.attempts {
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-secondary);
}

.btn-action {
  padding: 4px 10px;
  font-size: 11px;
  min-width: 70px;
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
