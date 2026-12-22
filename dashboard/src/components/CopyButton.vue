<script setup lang="ts">
import { ref } from 'vue'
import { showError } from '../notices'

const props = defineProps<{ value: unknown }>()

// Browsers offer the clipboard only over HTTPS and on localhost
const canCopy = Boolean(navigator.clipboard)
const copied = ref(false)

async function copy() {
  try {
    await navigator.clipboard.writeText(typeof props.value === 'string' ? props.value : JSON.stringify(props.value))
    copied.value = true
    setTimeout(() => (copied.value = false), 1500)
  } catch (err) {
    showError('Failed to copy the id', err)
  }
}
</script>

<template>
  <button v-if="canCopy" type="button" class="copy-btn" :class="{ copied }" title="Copy ID" @click="copy">
    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <polyline v-if="copied" points="20 6 9 17 4 12"></polyline>
      <template v-else>
        <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
      </template>
    </svg>
  </button>
</template>

<style scoped>
.copy-btn {
  background: none;
  border: none;
  padding: 2px;
  cursor: pointer;
  color: #9ca3af;
  vertical-align: middle;
}

.copy-btn:hover { color: #6b7280; }
.copy-btn.copied { color: #16a34a; }
</style>
