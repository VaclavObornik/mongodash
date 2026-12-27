<script setup lang="ts">
import { useData, withBase } from 'vitepress'

const { page } = useData()
</script>

<template>
    <a class="markdown-link" :href="withBase(`/${page.relativePath}`)" target="_blank">View as Markdown</a>
</template>

<style scoped>
.markdown-link {
    display: block;
    margin-bottom: 8px;
    font-size: 13px;
    text-align: right;
    color: var(--vp-c-text-2);
}
.markdown-link:hover {
    color: var(--vp-c-brand-1);
}
</style>
