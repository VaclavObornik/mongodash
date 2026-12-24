<script setup lang="ts">
import { ref } from 'vue'

const props = defineProps<{ action: () => Promise<void>; disabled?: boolean }>()

const isSending = ref(false)

async function run(event: MouseEvent) {
  // The table is sorted again after an action, so the second click of a double click can hit the button of another row
  const isRepeated = event.detail > 1
  if (isRepeated || props.disabled || isSending.value) return
  isSending.value = true
  try {
    await props.action()
  } finally {
    isSending.value = false
  }
}
</script>

<template>
  <!-- `disabled` would take the keyboard focus away, and a held Enter key would click again and again -->
  <button
    type="button"
    class="btn btn-secondary"
    :aria-disabled="disabled || isSending"
    @keydown.enter="$event.repeat && $event.preventDefault()"
    @click="run"
  >
    <slot />
  </button>
</template>

<style scoped>
.btn { white-space: nowrap; }
</style>
