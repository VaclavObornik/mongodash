import { waitUntil } from '../../src/testing/waitUntil';
import { canMountDashboard, mountDashboard, vue } from '../testHelpersDashboard';

describe('Dashboard navigation (view scripts with the real router, without a DOM)', () => {
    if (!canMountDashboard) {
        it.skip('needs a Node.js version where Jest can require ESM', () => undefined);
        return;
    }

    let startedRequests: number;
    let finishedRequests: number;
    let views: Record<string, any>;
    let refreshTrigger: { value: number };
    let router: any;
    let unmount: () => void;

    const respond = async () => {
        startedRequests++;
        await new Promise((resolve) => setImmediate(resolve));
        finishedRequests++;
        return { items: [], total: 0 };
    };

    const settled = (url: string) =>
        waitUntil(() => startedRequests === finishedRequests && router.currentRoute.value.fullPath === url, {
            timeoutMs: 3000,
            pollIntervalMs: 5,
            stabilityDurationMs: 50,
        });

    const open = async (url: string) => {
        await router.push(url);
        await settled(url);
    };

    const cronFilter = () => views['CronView.vue'].filter;
    const reactiveFilters = () => views['ReactiveView.vue'].filters;

    beforeEach(async () => {
        startedRequests = 0;
        finishedRequests = 0;
        refreshTrigger = vue.ref(0);
        ({ router, views, unmount } = await mountDashboard({
            url: '/',
            modules: {
                '../api': { api: { cron: { list: respond }, reactive: { list: respond } } },
                '../store': { refreshState: { trigger: refreshTrigger, backgroundTrigger: vue.ref(0) } },
            },
        }));
        await settled('/reactive');
    });

    afterEach(() => unmount());

    it('keeps the filter of a cron task opened from the reactive tasks', async () => {
        await open('/cron?filter=cleanup');
        expect(cronFilter().value).toBe('cleanup');
        await open('/cron?filter=nightly-report');
        expect(cronFilter().value).toBe('nightly-report');
        await open('/cron');
        expect(cronFilter().value).toBe('');
    });

    it('keeps the filters when going back and forward', async () => {
        await open('/reactive?collection=orders');
        await open('/cron?filter=cleanup');
        router.back();
        await settled('/reactive?collection=orders');
        expect(reactiveFilters().collection).toBe('orders');
        router.forward();
        await settled('/cron?filter=cleanup');
        expect(cronFilter().value).toBe('cleanup');
    });

    it('keeps the cron filter during an auto refresh', async () => {
        await open('/cron?filter=cleanup');
        const requestsBefore = startedRequests;
        refreshTrigger.value++;
        await waitUntil(() => startedRequests > requestsBefore);
        await settled('/cron?filter=cleanup');
    });

    it('keeps the reactive filter when a cron search was still pending', async () => {
        await open('/cron');
        cronFilter().value = 'night';
        await router.push('/reactive?task=send-email');
        await views['CronView.vue'].list.load();
        await settled('/reactive?task=send-email');
        await open('/cron');
        expect(cronFilter().value).toBe('');
    });
});
