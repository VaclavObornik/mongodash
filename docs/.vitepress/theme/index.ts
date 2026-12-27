import type { Theme } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import { h } from 'vue'
import Diagram from './Diagram.vue'
import MarkdownLink from './MarkdownLink.vue'
import './style.css'
import './diagrams.css'

export default {
    extends: DefaultTheme,
    Layout: () =>
        h(DefaultTheme.Layout, null, {
            'home-hero-image': () => h(Diagram, { name: 'change-to-task' }),
            'doc-before': () => h(MarkdownLink),
        }),
    enhanceApp: ({ app }) => {
        app.component('Diagram', Diagram)
        // Without this, the build ignores a broken component.
        app.config.throwUnhandledErrorInProduction = import.meta.env.SSR
    },
} satisfies Theme
