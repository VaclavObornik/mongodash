import { waitUntil } from '../../src/testing/waitUntil';
import { canMountDashboard, mountDashboard } from '../testHelpersDashboard';

describe('Dashboard navigation', () => {
    if (!canMountDashboard) {
        it.skip('needs a Node.js version where Jest can require ESM', () => undefined);
        return;
    }

    let requests: string[];
    let startedRequests: number;
    let finishedRequests: number;
    let views: Record<string, any>;
    let refreshState: Record<string, { value: number }>;
    let router: any;
    let unmount: () => void;

    const respond = async (address: string) => {
        startedRequests++;
        requests.push(new URL(address, 'http://localhost').pathname);
        await new Promise((resolve) => setImmediate(resolve));
        finishedRequests++;
        return new Response(JSON.stringify({ items: [], total: 0, stats: { statuses: [], errorCount: 0 } }));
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
        requests = [];
        startedRequests = 0;
        finishedRequests = 0;
        const dashboard = await mountDashboard({ url: '/', globals: { fetch: respond } });
        ({ router, views, unmount } = dashboard);
        refreshState = dashboard.store.refreshState;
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
        refreshState.trigger.value++;
        await waitUntil(() => startedRequests > requestsBefore);
        await settled('/cron?filter=cleanup');
    });

    it.each(['trigger', 'backgroundTrigger'])('loads only the list of the open view (%s of the refresh)', async (trigger) => {
        await open('/cron');
        requests = [];
        refreshState[trigger].value++;
        await waitUntil(() => requests.length > 0);
        await settled('/cron');
        expect(requests).toEqual(['/dashboard/api/cron/list']);
        requests = [];
        await open('/reactive');
        expect(requests).toEqual(['/dashboard/api/reactive/list', '/dashboard/api/info']);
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
