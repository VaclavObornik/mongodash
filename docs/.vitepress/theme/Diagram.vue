<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps<{ name: string }>()

const files = import.meta.glob('../../diagrams/*.svg', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const svg = files[`../../diagrams/${props.name}.svg`]
/** 0 for a still picture. */
const steps = Math.max(0, ...[...svg.matchAll(/\bfrom-(\d+)/g)].map(([, step]) => Number(step)))
const SECONDS_PER_STEP = 2.4

/** `undefined` shows the complete picture. */
const step = ref<number>()
const playing = ref(false)
const root = ref<HTMLElement>()
let timer: ReturnType<typeof setTimeout> | undefined
let observer: IntersectionObserver | undefined

const label = computed(() => (playing.value ? 'Pause' : step.value ? 'Continue' : 'Play'))

function schedule() {
    clearTimeout(timer)
    if (!playing.value) return
    timer = setTimeout(
        () => {
            const next = (step.value ?? 0) + 1
            playing.value = next <= steps
            step.value = playing.value ? next : undefined
            schedule()
        },
        step.value ? SECONDS_PER_STEP * 1000 : 500,
    )
}

function toggle() {
    observer?.disconnect()
    playing.value = !playing.value
    if (playing.value) step.value ??= 0
    schedule()
}

function go(to: number) {
    observer?.disconnect()
    playing.value = false
    clearTimeout(timer)
    step.value = to
}

watch(step, (current) => {
    root.value?.querySelectorAll('ol > li').forEach((item, index) => item.classList.toggle('current', index + 1 === current))

    // On a narrow screen only a part of the picture is visible.
    const picture = root.value?.querySelector('.picture')
    const active = picture?.querySelector(`.on-${current}`)?.getBoundingClientRect()
    if (picture && active) {
        const { left, width } = picture.getBoundingClientRect()
        picture.scrollBy({ left: active.left + active.width / 2 - left - width / 2 })
    }
})

onMounted(() => {
    if (!steps || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    observer = new IntersectionObserver(([entry]) => entry.isIntersecting && toggle(), { threshold: 0.8 })
    observer.observe(root.value!.querySelector('.picture')!)
})
onBeforeUnmount(() => {
    observer?.disconnect()
    clearTimeout(timer)
})
</script>

<template>
    <figure ref="root" class="diagram" :class="{ steps }" :data-step="step">
        <div class="picture" v-html="svg" />
        <div v-if="steps" class="controls">
            <button type="button" class="play" @click="toggle">{{ label }}</button>
            <button type="button" :aria-disabled="!step || step <= 1" aria-label="Previous step" @click="step && step > 1 && go(step - 1)">←</button>
            <button type="button" :aria-disabled="step === steps" aria-label="Next step" @click="step !== steps && go((step ?? 0) + 1)">→</button>
            <span class="position" :aria-live="playing ? 'off' : 'polite'">{{ step ? `Step ${step} of ${steps}` : `${steps} steps` }}</span>
        </div>
        <slot />
    </figure>
</template>

<style scoped>
.diagram {
    margin: 24px 0;
}
.diagram.steps {
    border: 1px solid var(--vp-c-divider);
    border-radius: 12px;
    padding: 12px;
}
.picture {
    overflow-x: auto;
    scroll-behavior: smooth;
}
.picture :deep(svg) {
    display: block;
    width: 100%;
    min-width: 560px;
    height: auto;
}
.diagram :deep(img) {
    display: none;
}
.controls {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 4px 0;
    font-size: 14px;
}
.controls button {
    min-width: 36px;
    height: 32px;
    padding: 0 12px;
    border: 1px solid var(--vp-c-divider);
    border-radius: 8px;
    font-weight: 500;
}
.controls button:hover:not([aria-disabled='true']) {
    border-color: var(--vp-c-brand-1);
    color: var(--vp-c-brand-1);
}
.controls button[aria-disabled='true'] {
    opacity: 0.4;
}
.controls .play {
    min-width: 88px;
}
.position {
    color: var(--vp-c-text-2);
}
.diagram :deep(ol) {
    margin: 12px 0 0;
}
.diagram :deep(li) {
    border-radius: 6px;
    padding: 2px 8px;
    transition: background-color 0.3s;
}
.diagram :deep(li.current) {
    background: var(--vp-c-brand-soft);
}
</style>
