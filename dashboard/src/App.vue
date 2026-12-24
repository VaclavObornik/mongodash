<script setup lang="ts">
import { onMounted, onUnmounted, ref, computed } from 'vue'
import { useRoute } from 'vue-router'
import { refreshState, refreshAll, setAutoRefresh, setTimezone, setLocale, fetchInfo, infoError } from './store'
import LiveTimeAgo from './components/LiveTimeAgo.vue'
import ModalDialog from './components/ModalDialog.vue'
import NoticeArea from './components/NoticeArea.vue'

function parseDate(d: Date | string | undefined): Date | null {
  if (!d) return null
  return typeof d === 'string' ? new Date(d) : d
}

const progressPercent = ref(0)
let progressIntervalId: ReturnType<typeof setInterval> | null = null
const showSettings = ref(false)

function updateProgress() {
  if (!refreshState.autoRefresh.value) {
    progressPercent.value = 0
    return
  }
  const intervalMs = refreshState.intervalSeconds.value * 1000
  const elapsed = Date.now() - refreshState.lastTick.value.getTime()
  progressPercent.value = Math.min(100, (elapsed / intervalMs) * 100)
}

function startProgressTimer() {
  if (progressIntervalId) clearInterval(progressIntervalId)
  progressIntervalId = setInterval(updateProgress, 100) // Update every 100ms for smooth animation
}

const autoRefreshValue = computed(() => refreshState.autoRefresh.value ? refreshState.intervalSeconds.value : 0)

function handleAutoRefreshChange(e: Event) {
  const value = Number((e.target as HTMLSelectElement).value)
  setAutoRefresh(value)
}

function handleTimezoneChange(e: Event) {
  const value = (e.target as HTMLSelectElement).value as 'local' | 'utc'
  setTimezone(value)
}

function handleLocaleChange(e: Event) {
  const value = (e.target as HTMLSelectElement).value
  setLocale(value)
}

onMounted(() => {
  fetchInfo()
  startProgressTimer()
})

onUnmounted(() => {
  if (progressIntervalId) clearInterval(progressIntervalId)
})

// Tabs configuration (Legacy - replaced by sidebar)
// const tabs = [
//   { name: 'reactive', label: 'Reactive Tasks', path: '/reactive' },
//   { name: 'cron', label: 'Cron Tasks', path: '/cron' },
// ]

const reactiveTasksByCollection = computed(() => {
  // A plain {} already has properties such as `constructor`, which can also be the name of a collection
  const groups: Record<string, typeof refreshState.reactiveTasks.value> = Object.create(null)
  refreshState.reactiveTasks.value.forEach(t => {
    if (!groups[t.collection]) groups[t.collection] = []
    groups[t.collection].push(t)
  })
  return groups
})

const route = useRoute()

const SIDEBAR_KEY = 'mongodash_sidebar_open'
const isSidebarOpen = ref(wasSidebarOpen())

function wasSidebarOpen() {
  try {
    return sessionStorage.getItem(SIDEBAR_KEY) === 'true'
  } catch {
    return false
  }
}

function toggleSidebar() {
  isSidebarOpen.value = !isSidebarOpen.value
  sessionStorage.setItem(SIDEBAR_KEY, String(isSidebarOpen.value))
}

const statBadges = [
  { key: 'pending', label: 'pending', kind: 'pending' },
  { key: 'processing', label: 'processing', kind: 'processing' },
  { key: 'success', label: 'completed', kind: 'success' },
  { key: 'failed', label: 'failed', kind: 'error' },
  { key: 'error', label: 'with an error', kind: 'warning' }
] as const

// The router compares only the path, so without this every link of the open view would be the current page
const linkState = (isCurrent: boolean) => ({ class: { active: isCurrent }, 'aria-current': isCurrent ? 'page' as const : undefined })

const isCronTaskSelected = computed(() => refreshState.cronTasks.value.some(task => task.id === route.query.filter))
const isReactiveTaskSelected = computed(() =>
  refreshState.reactiveTasks.value.some(task => task.name === route.query.task || task.collection === route.query.collection)
)
</script>

<template>
  <div class="container">
    <header>
      <div class="header-row">
        <div class="header-title">
          <!-- Logo removed as per user request -->
          <h1>
            Task Management
            <span v-if="refreshState.databaseName.value" class="title-separator">:</span>
            <span v-if="refreshState.databaseName.value" class="db-name">{{ refreshState.databaseName.value }}</span>
          </h1>
        </div>
        <div class="header-controls">
           <button type="button" class="btn btn-secondary refresh-btn" @click="refreshAll()">Refresh</button>
           <div class="auto-refresh-wrapper">
              <select :value="autoRefreshValue" @change="handleAutoRefreshChange" class="auto-refresh-select">
                 <option :value="0">Auto Refresh: Off</option>
                 <option :value="5">Auto Refresh: 5s</option>
                 <option :value="10">Auto Refresh: 10s</option>
                 <option :value="30">Auto Refresh: 30s</option>
                 <option :value="60">Auto Refresh: 1m</option>
              </select>
              <div v-if="refreshState.autoRefresh.value" class="refresh-progress">
                <div class="refresh-progress-bar" :style="{ width: progressPercent + '%' }"></div>
              </div>
           </div>
           <button class="settings-btn" @click="showSettings = true" title="Settings">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.1a2 2 0 0 1-1-1.72v-.51a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"></path>
                <circle cx="12" cy="12" r="3"></circle>
              </svg>
           </button>
        </div>
      </div>
    </header>
    <NoticeArea />
    <div class="layout">
      <button type="button" class="sidebar-toggle" aria-controls="sidebar" :aria-expanded="isSidebarOpen" @click="toggleSidebar">
        {{ isSidebarOpen ? 'Hide the tasks' : 'Show the tasks' }}
      </button>
      <aside id="sidebar" class="sidebar" :class="{ open: isSidebarOpen }">
        <div v-if="infoError" class="load-error sidebar-error" role="alert"><strong>Failed to load the overview. These numbers can be old.</strong> {{ infoError }}</div>
        <div class="sidebar-section">
          <router-link
            to="/reactive"
            class="sidebar-title-link"
            v-bind="linkState(route.path === '/reactive' && !isReactiveTaskSelected)"
          >
            Reactive Tasks
          </router-link>
          <div v-for="(tasks, collection) in reactiveTasksByCollection" :key="collection" class="collection-group">
            <router-link
              :to="{ path: '/reactive', query: { collection: collection } }"
              class="collection-title-link"
              v-bind="linkState(route.path === '/reactive' && route.query.collection === collection)"
            >
              {{ collection }}
            </router-link>
            <div class="sidebar-links">
              <router-link
                v-for="t in tasks"
                :key="t.name"
                :to="{ path: '/reactive', query: { task: t.name } }"
                class="sidebar-link"
                v-bind="linkState(route.path === '/reactive' && route.query.task === t.name)"
              >
                <span class="link-bullet" aria-hidden="true">•</span>
                <span class="link-content">
                  <span class="link-label">{{ t.name }}</span>
                  <span class="link-note sidebar-stats">
                    <template v-for="{ key, label, kind } in statBadges" :key="key">
                      <template v-if="t.stats[key] > 0">
                        <span v-if="key === 'error'" class="stat-pipe" aria-hidden="true">|</span>
                        <span class="stat-badge" :class="kind" :title="`${t.stats[key]} ${label}`" :aria-label="`${t.stats[key]} ${label}`">{{ t.stats[key] }}</span>
                      </template>
                    </template>
                  </span>
                </span>
              </router-link>
            </div>
          </div>
        </div>

        <div class="sidebar-section">
          <router-link
            to="/cron"
            class="sidebar-title-link"
            v-bind="linkState(route.path === '/cron' && !isCronTaskSelected)"
          >
            Cron Tasks
          </router-link>
          <div class="sidebar-links">
            <router-link
              v-for="t in refreshState.cronTasks.value"
              :key="t.id"
              :to="{ path: '/cron', query: { filter: t.id } }"
              class="sidebar-link"
              :class="{ 'status-failed': t.status === 'failed' }"
              v-bind="linkState(route.path === '/cron' && route.query.filter === t.id)"
            >
              <span class="link-bullet" aria-hidden="true">•</span>
              <span class="link-content">
                <span class="link-label">{{ t.id }}</span>
                <span v-if="t.status === 'failed'" class="link-note status-badge error" title="Failed" aria-label="Failed">!</span>
                <span v-else-if="t.status === 'running'" class="link-note status-badge processing" title="Running" aria-label="Running">⋯</span>
                <small v-else-if="t.status === 'scheduled'" class="link-note cron-next-run">runs now</small>
                <small v-else-if="parseDate(t.nextRunAt)" class="link-note cron-next-run"><LiveTimeAgo :date="parseDate(t.nextRunAt)!" /></small>
              </span>
            </router-link>
          </div>
        </div>
      </aside>

      <main class="main-content">
        <router-view v-slot="{ Component }">
          <keep-alive>
            <component :is="Component" />
          </keep-alive>
        </router-view>
      </main>
    </div>

    <!-- Settings Modal -->
    <ModalDialog v-if="showSettings" title="Settings" @close="showSettings = false">
          <label class="setting-row">
            <span>Timezone</span>
            <select autofocus :value="refreshState.timezone.value" @change="handleTimezoneChange">
              <option value="local">Local Time</option>
              <option value="utc">UTC</option>
            </select>
          </label>
          <label class="setting-row">
            <span>Date/Time Format</span>
            <select :value="refreshState.locale.value" @change="handleLocaleChange">
              <option value="auto">Auto (System Default)</option>
              <option value="en-US">English (US) - MM/DD/YYYY, 12h</option>
              <option value="en-GB">English (UK) - DD/MM/YYYY, 24h</option>
              <option value="cs-CZ">Czech - D.M.YYYY, 24h</option>
              <option value="sv-SE">Swedish (ISO) - YYYY-MM-DD, 24h</option>
            </select>
          </label>
    </ModalDialog>
  </div>
</template>

<style>
:root {
  --bg-color: #f8fafc;
  --card-bg: #ffffff;
  --text-primary: #1e293b;
  --text-secondary: #64748b;
  --border-color: #e2e8f0;
  --primary-color: #3b82f6;
  --primary-hover: #2563eb;
  --success-color: #10b981;
  --warning-color: #f59e0b;
  --danger-color: #ef4444;
  --font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
}

body {
  font-family: var(--font-family);
  background-color: var(--bg-color);
  color: var(--text-primary);
  margin: 0;
  padding: 20px;
  line-height: 1.5;
}

.container {
  max-width: 1800px;
  margin: 0 auto;
}

.layout {
  display: flex;
  gap: 24px;
  align-items: flex-start;
}

.sidebar {
  box-sizing: border-box;
  width: 240px;
  min-width: 240px;
  position: sticky;
  top: 20px;
  background: var(--card-bg);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  padding: 16px;
  box-shadow: 0 1px 3px rgba(0,0,0,0.05);
  max-height: calc(100vh - 40px);
  overflow-y: auto;
}

.main-content {
  flex: 1;
  min-width: 0;
}

.sidebar-toggle { display: none; }

@media (max-width: 767px) {
  .layout {
    flex-direction: column;
    align-items: stretch;
    gap: 16px;
  }

  .sidebar-toggle {
    display: block;
    padding: 8px 16px;
    font: inherit;
    font-size: 14px;
    color: var(--text-secondary);
    background: var(--card-bg);
    border: 1px solid var(--border-color);
    border-radius: 6px;
    cursor: pointer;
  }

  .sidebar {
    position: static;
    width: auto;
    max-height: none;
  }

  .sidebar:not(.open) { display: none; }
}

header { margin-bottom: 24px; }

.header-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}

.header-title {
  display: flex;
  align-items: center;
  gap: 12px;
}

.logo {
  height: 32px;
  width: auto;
}

.header-controls {
  display: flex;
  align-items: center;
  gap: 12px;
}

.title-separator {
  margin: 0 8px;
  color: var(--text-secondary);
  font-weight: 400;
}

.db-name {
  overflow-wrap: anywhere;
  color: var(--primary-color);
}

h1 {
  font-size: 24px;
  font-weight: 700;
  margin: 0;
}

.auto-refresh {
  font-size: 14px;
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  gap: 12px;
}

.auto-refresh-toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
    user-select: none;
}

.interval-select {
    padding: 4px 8px;
    border: 1px solid var(--border-color);
    border-radius: 4px;
    font-size: 12px;
    min-width: auto !important; /* Override global min-width */
}

.auto-refresh-wrapper {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.auto-refresh-select {
    padding: 6px 12px;
    border: 1px solid var(--border-color);
    border-radius: 6px;
    font-size: 14px;
    color: var(--text-secondary);
    min-width: auto !important;
    cursor: pointer;
}

button.refresh-btn { padding: 6px 12px; }

.refresh-progress {
    height: 2px;
    background: transparent;
    margin: 0 4px;
}

.refresh-progress-bar {
    height: 100%;
    background: #d1d5db; /* Light gray */
    transition: width 0.1s linear;
}

.sidebar-section {
  margin-bottom: 32px;
}

.sidebar-section:last-child {
  margin-bottom: 0;
}

.sidebar-title-link {
  display: block;
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-secondary);
  margin: 0 0 12px 0;
  font-weight: 700;
  text-decoration: none;
  padding: 4px 8px;
  border-radius: 6px;
  transition: all 0.2s;
}

.sidebar-title-link:hover {
  background: #f1f5f9;
  color: var(--primary-color);
}

.sidebar-title-link.active {
  background: #eff6ff;
  color: var(--primary-color);
}

.collection-group {
  margin-bottom: 16px;
}

.collection-title {
  font-size: 13px;
  font-weight: 600;
  margin: 0 0 8px 0;
  color: var(--text-primary);
  display: flex;
  align-items: center;
  gap: 6px;
}

.collection-title code {
  font-family: var(--font-mono);
  font-weight: 500;
  background: #f1f5f9;
  padding: 1px 4px;
  border-radius: 4px;
  font-size: 12px;
}

.collection-title-link {
  display: block;
  font-size: 12px;
  font-weight: 500;
  font-family: var(--font-mono);
  margin: 0 0 8px 0;
  padding: 4px 8px;
  overflow-wrap: anywhere;
  color: var(--text-secondary);
  text-decoration: none;
  cursor: pointer;
  border-radius: 4px;
  background: #f8fafc;
  border: 1px solid transparent;
  transition: all 0.15s;
}

.collection-title-link:hover {
  background: #e2e8f0;
  color: var(--text-primary);
}

.collection-title-link.active {
  background: #eff6ff;
  color: var(--primary-color);
  border-color: #dbeafe;
}

.sidebar-links {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sidebar-link {
  display: flex;
  align-items: baseline;
  padding: 6px 8px;
  color: var(--text-primary);
  text-decoration: none;
  font-size: 13px;
  border-radius: 6px;
  transition: all 0.2s;
  margin-bottom: 2px;
  gap: 8px;
}

/* The note (time or badges) moves under a name that does not fit next to it. */
.link-content {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  min-width: 0;
}

.link-note { margin-left: auto; }

.link-label {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar-stats {
  display: flex;
  gap: 4px;
  align-items: center;
}

.stat-pipe {
  color: #d1d5db;
  font-size: 12px;
  margin: 0 2px;
}

.stat-badge {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 4px;
  border-radius: 4px;
  min-width: 12px;
  text-align: center;
}

.status-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  white-space: nowrap;
}

.stat-badge.error, .status-badge.error {
  background: #fef2f2;
  color: #dc2626;
  border: 1px solid #fee2e2;
}

.stat-badge.processing, .status-badge.processing {
  background: #eff6ff;
  color: #2563eb;
  border: 1px solid #dbeafe;
}

.stat-badge.pending {
  background: #f8fafc;
  color: #64748b;
  border: 1px solid #f1f5f9;
}

.stat-badge.success {
  background: #f0fdf4;
  color: #16a34a;
  border: 1px solid #dcfce7;
}

.stat-badge.warning {
  background: #ffedd5;
  color: #c2410c;
  border: 1px solid #fed7aa;
}

.sidebar-link.status-failed .link-label {
  color: #dc2626;
}

.cron-next-run {
  font-size: 10px;
  color: #9ca3af;
}

.sidebar-link:hover {
  background: #f1f5f9;
  color: var(--primary-color);
}

.sidebar-link.active {
  background: #eff6ff;
  color: var(--primary-color);
  font-weight: 500;
}

.sidebar-link.active .link-bullet {
  color: var(--primary-color);
}

/* Common Components Styles */
:focus-visible {
  outline: 2px solid var(--primary-color);
  outline-offset: 2px;
}

.card {
  background: var(--card-bg);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  box-shadow: 0 1px 3px rgba(0,0,0,0.05);
  overflow: hidden;
  position: relative;
  margin-bottom: 24px;
}

.toolbar {
  padding: 16px;
  border-bottom: 1px solid var(--border-color);
  display: flex;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
}

input[type="text"], select {
  padding: 8px 12px;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  font-size: 14px;
}

button.btn {
  padding: 8px 16px;
  background-color: var(--primary-color);
  color: white;
  border: none;
  border-radius: 6px;
  font-size: 14px;
  cursor: pointer;
  font-weight: 500;
  transition: background 0.2s;
}

button.btn:hover:not(:disabled, [aria-disabled='true']) { background-color: var(--primary-hover); }
button.btn:is(:disabled, [aria-disabled='true']) { opacity: 0.5; cursor: not-allowed; }

button.btn-secondary {
  background-color: white;
  color: var(--text-secondary);
  border: 1px solid var(--border-color);
}

button.btn-secondary:hover:not(:disabled, [aria-disabled='true']) { background-color: #f1f5f9; }

button.btn-danger { background-color: var(--danger-color); }
button.btn-danger:hover:not(:disabled) { background-color: #dc2626; }

table {
  width: 100%;
  /* Collapsed borders do not move with a sticky cell. */
  border-collapse: separate;
  border-spacing: 0;
  font-size: 14px;
}

th {
  background-color: #f8fafc;
  text-align: left;
  padding: 12px 16px;
  font-weight: 600;
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border-color);
}

td {
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-color);
  vertical-align: middle;
}

td code {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 12px;
  background: var(--bg-secondary);
  padding: 2px 6px;
  border-radius: 4px;
  color: var(--text-primary);
}

tr:last-child td { border-bottom: none; }

/* Fits without scrolling from a window of 1024 px. In a smaller one it scrolls under the sticky actions. */
.list-table {
  table-layout: fixed;
  min-width: 680px;
}

.list-table th,
.list-table td {
  box-sizing: border-box;
  padding: 12px 8px;
  overflow-wrap: break-word;
}

.list-table th:first-child,
.list-table td:first-child { padding-left: 16px; }

.clickable { cursor: pointer; }

.detail-link { color: inherit; }

.id-cell {
  display: flex;
  align-items: flex-start;
  gap: 4px;
}

.clamped {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
  overflow-wrap: anywhere;
}

.task-detail {
  width: min(680px, 80vw);
  font-size: 14px;
}

.task-detail dl {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 8px 20px;
  margin: 0;
}

.task-detail dt,
.task-detail small { color: var(--text-secondary); }

.task-detail dd {
  margin: 0;
  overflow-wrap: anywhere;
}

.task-detail h4 { margin: 24px 0 8px; }

.task-detail ol {
  margin: 0;
  padding: 0;
  list-style: none;
}

.task-detail li {
  padding: 8px 0;
  border-top: 1px solid var(--border-color);
}

.task-detail li .status-badge { margin-right: 8px; }

.task-detail pre {
  margin: 4px 0 0;
  padding: 12px;
  font-size: 12px;
  color: #b91c1c;
  background: #fef2f2;
  border-radius: 6px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.actions-cell {
  position: sticky;
  right: 0;
  z-index: 1;
  border-left: 1px solid var(--border-color);
}

td.actions-cell { background-color: var(--card-bg); }

.clickable:hover { background-color: rgba(59, 130, 246, 0.04); }

/* The sticky cell covers the scrolled ones, so it needs the same color without transparency. */
.clickable:hover .actions-cell { background-color: #f7fafe; }

/* The keyboard focus must not stop under the sticky cells. Their own buttons are always in view and must not scroll the table. */
.table-responsive { scroll-padding-right: 130px; }
.actions-cell button { scroll-margin-right: -130px; }

/* Delayed, so that a fast answer changes only the rows. */
.load-bar {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 3px;
  background: linear-gradient(90deg, transparent, var(--primary-color), transparent) 0 0 / 50% 100% no-repeat;
  opacity: 0;
  animation: load-bar 1.2s linear 0.4s infinite;
}

@keyframes load-bar {
  from { background-position: -100% 0; opacity: 1; }
  to { background-position: 200% 0; opacity: 1; }
}

.load-error {
  padding: 12px 16px;
  background: #fef2f2;
  color: #b91c1c;
  border-bottom: 1px solid #fee2e2;
  font-size: 14px;
}

.sidebar-error {
  margin-bottom: 16px;
  padding: 8px;
  font-size: 12px;
  overflow-wrap: anywhere;
}

.status-badge {
  display: inline-flex;
  align-items: center;
  padding: 4px 8px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 500;
}

.status-pending { background: #f3f4f6; color: #4b5563; }
.status-processing { background: #dbf4ff; color: #0369a1; }
.status-completed { background: #dcfce7; color: #15803d; }
.status-failed { background: #fee2e2; color: #b91c1c; }
.status-locked { background: #ede9fe; color: #6d28d9; }
.status-warning { background: #ffedd5; color: #c2410c; }

.pagination {
  padding: 16px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  border-top: 1px solid var(--border-color);
}

.error-text {
  color: var(--danger-color);
  font-size: 12px;
  display: block;
  margin-top: 4px;
  max-width: 300px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.settings-btn {
  background: none;
  border: none;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 8px;
  color: var(--text-secondary);
  border-radius: 6px;
  transition: all 0.2s;
  height: 35px; /* Match auto-refresh select height roughly */
  width: 35px;
}

.settings-btn:hover {
  background-color: #f1f5f9;
  color: var(--text-primary);
}

.modal {
  background: var(--card-bg);
  border-radius: 12px;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
  min-width: 300px;
  max-width: 90%;
  padding: 0;
  border: none;
  color: inherit;
}

.modal::backdrop {
  background: rgba(0, 0, 0, 0.4);
}

.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 20px;
  border-bottom: 1px solid var(--border-color);
}

.modal-header h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.modal-close {
  background: none;
  border: none;
  font-size: 24px;
  cursor: pointer;
  color: var(--text-secondary);
  line-height: 1;
  padding: 0;
}

.modal-close:hover {
  color: var(--text-primary);
}

.modal-body {
  padding: 20px;
}

.setting-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
}

.setting-row span {
  font-size: 14px;
  color: var(--text-primary);
}

.setting-row select {
  padding: 6px 12px;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  font-size: 14px;
}
</style>
