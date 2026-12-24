<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import NoticeArea from './NoticeArea.vue'

defineProps<{ title: string }>()
const emit = defineEmits<{ close: [] }>()

const dialog = ref<HTMLDialogElement>()

// A click alone is not enough: a text selection can end on the backdrop, and so can the double click that opened the dialog
const isPressed = ref(false)
const isBackdrop = (event: MouseEvent) => event.target === dialog.value

onMounted(() => dialog.value?.showModal())
// Closing gives the focus back to the button that opened the dialog
onBeforeUnmount(() => dialog.value?.close())
</script>

<template>
  <dialog
    ref="dialog"
    class="modal"
    aria-labelledby="modal-title"
    @close="emit('close')"
    @mousedown="isPressed = isBackdrop($event) && $event.detail < 2"
    @mouseup="isPressed &&= isBackdrop($event)"
    @click.self="isPressed && emit('close')"
  >
    <div class="modal-header">
      <h3 id="modal-title">{{ title }}</h3>
      <button type="button" class="modal-close" aria-label="Close" @click="emit('close')">&times;</button>
    </div>
    <div class="modal-body">
      <slot />
    </div>
    <!-- The page behind an open dialog cannot be used, and neither can its notices -->
    <NoticeArea />
  </dialog>
</template>
