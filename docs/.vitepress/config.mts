import { defineConfig } from 'vitepress'

export default defineConfig({
    base: '/mongodash/',
    title: "Mongodash",
    description: "A modern JavaScript & Typescript MongoDB-based utility library",
    cleanUrls: true,
    themeConfig: {
        logo: '/logo-backgroundless.png',
        siteTitle: false,
        nav: [
            { text: 'Home', link: '/' },
            { text: 'Getting Started', link: '/getting-started' },
            { text: 'GitHub', link: 'https://github.com/VaclavObornik/mongodash' }
        ],

        search: { provider: 'local' },

        sidebar: [
            {
                text: 'Introduction',
                items: [
                    { text: 'Getting Started', link: '/getting-started' },
                    { text: 'Initialization', link: '/initialization' },
                    { text: 'Upgrading to 3.0', link: '/upgrade-3' }
                ]
            },
            {
                text: 'Core Features',
                items: [
                    {
                        text: 'Reactive Tasks',
                        collapsed: false,
                        items: [
                            { text: 'Overview', link: '/reactive-tasks/' },
                            { text: 'Getting Started', link: '/reactive-tasks/getting-started' },
                            { text: 'Core Concepts', link: '/reactive-tasks/core-concepts' },
                            { text: 'Guides', link: '/reactive-tasks/guides' },
                            // After Guides: before it, VitePress leaves Guides out of the links to the previous and the next page
                            { text: 'Delivery Guarantees', link: '/reactive-tasks/guides#delivery-guarantees' },
                            { text: 'Examples', link: '/reactive-tasks/examples' },
                            { text: 'Configuration', link: '/reactive-tasks/configuration' },
                            { text: 'Retry Policy', link: '/reactive-tasks/policy-retry' },
                            { text: 'Cleanup Policy', link: '/reactive-tasks/policy-cleanup' },
                            { text: 'Changing a Task', link: '/reactive-tasks/evolution' },
                            { text: 'Reconciliation', link: '/reactive-tasks/reconciliation' },
                            { text: 'Finding and Retrying Tasks', link: '/reactive-tasks/management' },
                            { text: 'Monitoring', link: '/reactive-tasks/monitoring' },
                            { text: 'Before Production', link: '/reactive-tasks/production' },
                        ]
                    },
                    { text: 'Cron Tasks', link: '/cron-tasks' },
                    { text: 'Dashboard', link: '/dashboard' },
                    { text: 'Locks (withLock)', link: '/with-lock' },
                    { text: 'Transactions', link: '/with-transaction' },
                    { text: 'Error Handling', link: '/error-handling' },
                ]
            },
            {
                text: 'Utilities',
                items: [
                    { text: 'Process In Batches', link: '/process-in-batches' },
                    { text: 'Getters', link: '/getters' }
                ]
            },
            {
                text: 'Testing',
                items: [
                    { text: 'Overview', link: '/testing' },
                    { text: 'Testing Reactive Tasks', link: '/reactive-tasks/testing' }
                ]
            }
        ],

        socialLinks: [
            { icon: 'github', link: 'https://github.com/VaclavObornik/mongodash' }
        ],

        outline: [2, 3]
    }
})
