import { createRouter, createWebHashHistory } from 'vue-router'
const ReactiveView = () => import('../views/ReactiveView.vue')
const CronView = () => import('../views/CronView.vue')

const router = createRouter({
    history: createWebHashHistory(), // works under every path where an app serves the dashboard
    routes: [
        {
            path: '/',
            redirect: '/reactive'
        },
        {
            path: '/reactive',
            name: 'reactive',
            component: ReactiveView
        },
        {
            path: '/cron',
            name: 'cron',
            component: CronView
        }
    ]
})

export default router
