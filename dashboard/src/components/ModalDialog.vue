<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

defineProps<{ title: string }>()
const emit = defineEmits<{ close: [] }>()

const dialog = ref<HTMLDialogElement>()

onMounted(() => dialog.value?.showModal())
// Closing gives the focus back to the button that opened the dialog
onBeforeUnmount(() => dialog.value?.close())
</script>

<template>
  <dialog ref="dialog" class="modal" aria-labelledby="modal-title" @close="emit('close')" @click.self="emit('close')">
    <div class="modal-header">
      <h3 id="modal-title">{{ title }}</h3>
      <button type="button" class="modal-close" aria-label="Close" @click="emit('close')">&times;</button>
    </div>
    <div class="modal-body">
      <slot />
    </div>
  </dialog>
</template>
