import { createRequire } from 'node:module'
import { defineConfig, type DefaultTheme } from 'vitepress'
import { agentHead, writeAgentDocs } from './agentDocs'
import { writeRedirects } from './redirects'

const { version } = createRequire(import.meta.url)('../../package.json')
const REPOSITORY = 'https://github.com/VaclavObornik/mongodash'

const sidebar: DefaultTheme.SidebarItem[] = [
    {
        text: 'Start',
        items: [
            { text: 'Quickstart', link: '/getting-started' },
            { text: 'When to use Mongodash', link: '/when-to-use' },
            { text: 'Guarantees', link: '/guarantees' },
            { text: 'Connect to MongoDB', link: '/initialization' },
            { text: 'Recipes', link: '/recipes' },
        ],
    },
    {
        text: 'Reactive tasks',
        items: [
            { text: 'Overview', link: '/reactive-tasks/' },
            { text: 'How they work', link: '/reactive-tasks/core-concepts' },
            { text: 'Choose documents and changes', link: '/reactive-tasks/filters' },
            { text: 'Write a safe handler', link: '/reactive-tasks/handlers' },
            { text: 'Retry failed runs', link: '/reactive-tasks/policy-retry' },
            { text: 'Delay and pause tasks', link: '/reactive-tasks/flow-control' },
            { text: 'Change a deployed task', link: '/reactive-tasks/evolution' },
            { text: 'Collection scans', link: '/reactive-tasks/reconciliation' },
            { text: 'Clean up task records', link: '/reactive-tasks/policy-cleanup' },
        ],
    },
    {
        text: 'More tools',
        items: [
            { text: 'Cron tasks', link: '/cron-tasks' },
            { text: 'Locks', link: '/with-lock' },
            { text: 'Transactions', link: '/with-transaction' },
            { text: 'Batch processing', link: '/process-in-batches' },
        ],
    },
    {
        text: 'Operate',
        items: [
            { text: 'Go to production', link: '/production' },
            { text: 'Dashboard', link: '/dashboard' },
            { text: 'Metrics and alerts', link: '/reactive-tasks/monitoring' },
            { text: 'Errors and events', link: '/error-handling' },
            { text: 'Find and retry tasks', link: '/reactive-tasks/management' },
            { text: 'Test your tasks', link: '/testing' },
            { text: 'Troubleshooting', link: '/troubleshooting' },
        ],
    },
    {
        text: 'Reference',
        items: [
            { text: 'API', link: '/reference/api' },
            { text: 'Options of init()', link: '/reference/init-options' },
            { text: 'Options of reactiveTask()', link: '/reference/reactive-task-options' },
            { text: 'Events of onInfo', link: '/reference/events' },
            { text: 'Dashboard HTTP API', link: '/reference/dashboard-api' },
        ],
    },
    {
        text: 'More',
        items: [
            { text: 'Upgrade to 3.0', link: '/upgrade-3' },
            { text: 'Use it with a coding agent', link: '/ai-agents' },
        ],
    },
]

export default defineConfig({
    base: '/mongodash/',
    title: 'Mongodash',
    description:
        'Background jobs for Node.js that start when your data in MongoDB changes. With retries, crash recovery, cron tasks, locks and a dashboard. MongoDB is the only service it needs.',
    cleanUrls: true,
    lastUpdated: true,
    srcExclude: ['AGENTS.md'],
    sitemap: { hostname: 'https://vaclavobornik.github.io/mongodash/' },
    transformHead: agentHead,
    buildEnd: async (config) => {
        await Promise.all([writeAgentDocs(config), writeRedirects(config)])
    },
    themeConfig: {
        logo: '/logo-backgroundless.png',
        siteTitle: false,
        nav: [
            { text: 'Quickstart', link: '/getting-started' },
            { text: 'Reactive tasks', link: '/reactive-tasks/', activeMatch: '/reactive-tasks/' },
            { text: 'Reference', link: '/reference/api', activeMatch: '/reference/' },
            {
                text: `v${version}`,
                items: [
                    { text: 'Upgrade to 3.0', link: '/upgrade-3' },
                    { text: 'Changelog', link: `${REPOSITORY}/blob/master/CHANGELOG.md` },
                    { text: 'npm', link: 'https://www.npmjs.com/package/mongodash' },
                ],
            },
        ],
        sidebar,
        search: { provider: 'local' },
        socialLinks: [{ icon: 'github', link: REPOSITORY }],
        editLink: { pattern: `${REPOSITORY}/edit/master/docs/:path`, text: 'Edit this page on GitHub' },
        outline: [2, 3],
        footer: { message: 'Released under the MIT License.' },
    },
})
