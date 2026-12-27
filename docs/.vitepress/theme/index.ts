import { withBase, type Theme } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import { h } from 'vue'
import moved from '../moved.json'
import Diagram from './Diagram.vue'
import MarkdownLink from './MarkdownLink.vue'
import './style.css'
import './diagrams.css'

function followMovedHeading() {
    const page = location.pathname.slice(import.meta.env.BASE_URL.length - 1).replace(/\.html$/, '')
    const target = (moved as Record<string, string>)[page + location.hash]
    if (location.hash && target) location.replace(withBase(target))
}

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
        if (!import.meta.env.SSR) {
            followMovedHeading()
            addEventListener('hashchange', followMovedHeading)
        }
    },
} satisfies Theme
