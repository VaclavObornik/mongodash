<script setup lang="ts">
import { computed, ref } from 'vue'
import { dismissAllNotices, dismissNotice, notices } from '../notices'

const area = ref<HTMLElement>()

// Screen readers announce only what is added to a region that already exists, so both stay in the page
const regions = computed(() => [
  { role: 'status', notices: notices.value.filter(notice => notice.kind === 'success') },
  { role: 'alert', notices: notices.value.filter(notice => notice.kind === 'error') }
])

function dismiss(remove: () => void) {
  remove()
  // The clicked button disappears, and the keyboard focus with it
  area.value?.focus()
}
</script>

<template>
  <div ref="area" class="notice-area" tabindex="-1">
    <button v-if="notices.length > 1" type="button" class="btn btn-secondary dismiss-all" @click="dismiss(dismissAllNotices)">Dismiss all</button>
    <div v-for="region in regions" :key="region.role" :role="region.role">
      <div v-for="notice in region.notices" :key="notice.id" class="notice" :class="notice.kind">
        <span class="notice-text">{{ notice.text }}</span>
        <button type="button" class="notice-dismiss" aria-label="Dismiss" @click="dismiss(() => dismissNotice(notice.id))">&times;</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.notice-area {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 100;
  width: min(420px, calc(100vw - 40px));
  max-height: calc(100vh - 40px);
  overflow-y: auto;
  outline: none;
}

.dismiss-all {
  display: block;
  margin-left: auto;
}

.notice {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-top: 8px;
  padding: 12px 16px;
  font-size: 14px;
  overflow-wrap: anywhere;
  border: 1px solid;
  border-radius: 8px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
}

.notice-text {
  max-height: 20vh;
  overflow-y: auto;
}

.notice.success { background: #f0fdf4; color: #166534; border-color: #bbf7d0; }
.notice.error { background: #fef2f2; color: #991b1b; border-color: #fecaca; }

.notice-dismiss {
  padding: 0 4px;
  font-size: 18px;
  line-height: 1.2;
  color: inherit;
  background: none;
  border: none;
  cursor: pointer;
}
</style>
