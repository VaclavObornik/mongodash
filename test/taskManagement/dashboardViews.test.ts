import { waitUntil } from '../../src/testing/waitUntil';
import { canMountDashboard, mountDashboard, vue } from '../testHelpersDashboard';

interface SentRequest {
    method: string;
    path: string;
    query: Record<string, string>;
    body?: unknown;
}

(canMountDashboard ? describe : describe.skip)('Dashboard views (scripts with the real router, store and API client, without a DOM)', () => {
    let requests: SentRequest[];
    let pendingRequests: number;
    let answer: (request: SentRequest) => unknown;
    let timers: Array<{ callback: () => void; delay: number }>;
    let intervals: Array<{ callback: () => void; delay: number }>;
    let dashboard: Awaited<ReturnType<typeof mountDashboard>>;

    const reactive = () => dashboard.views['ReactiveView.vue'];
    const cron = () => dashboard.views['CronView.vue'];
    const sent = (method: string, path: string) => requests.filter((request) => request.method === method && request.path === path);
    const lastSent = (method: string, path: string) => sent(method, path).pop()!;

    const settled = () =>
        waitUntil(() => pendingRequests === 0 && Object.values(dashboard.views).every((view: any) => !view.loading.value), { pollIntervalMs: 5 });

    /** A change reaches the server through the router and the watchers, which run in promise callbacks. */
    const act = async (change: () => unknown) => {
        await change();
        await new Promise((resolve) => setImmediate(resolve));
        await settled();
    };
    const refresh = () => act(() => dashboard.store.refreshState.trigger.value++);
    const goTo = (url: string) => act(() => dashboard.router.push(url));
    const shownNotices = () => dashboard.notices.value.map(({ kind, text }: any) => [kind, text]);
    const currentUrl = () => dashboard.router.currentRoute.value.fullPath;

    const emptyInfo = { databaseName: 'db', reactiveTasks: [], cronTasks: [] };
    const page = (total: number, { limit = '20', skip = '0' }: Record<string, string>, statuses: unknown[] = []) => ({
        items: Array.from({ length: Math.max(0, Math.min(Number(limit), total - Number(skip))) }, (_, i) => ({ _id: `${Number(skip) + i}`, task: 't' })),
        total,
        stats: { statuses, errorCount: 0 },
    });

    const open = async (url: string) => {
        requests = [];
        pendingRequests = 0;
        timers = [];
        intervals = [];
        const fetch = async (target: string, { method = 'GET', body }: { method?: string; body?: string }) => {
            const { pathname, searchParams } = new URL(target, 'http://localhost');
            const request = { method, path: pathname.replace('/dashboard/api', ''), query: Object.fromEntries(searchParams), body: body && JSON.parse(body) };
            requests.push(request);
            pendingRequests++;
            try {
                return new Response(JSON.stringify(await answer(request)));
            } catch (error) {
                return new Response((error as Error).message, { status: 503 });
            } finally {
                pendingRequests--;
            }
        };
        dashboard = await mountDashboard({
            url,
            modules: {},
            globals: {
                window: { location: { pathname: '/dashboard' } },
                fetch,
                console: { ...console, error: jest.fn() },
                setTimeout: (callback: () => void, delay: number) => timers.push({ callback, delay }),
                setInterval: (callback: () => void, delay: number) => intervals.push({ callback, delay }),
                localStorage: { getItem: () => null, setItem: () => undefined },
            },
        });
        await waitUntil(() => (url.startsWith('/cron') ? cron() : reactive()), { pollIntervalMs: 5 });
        await settled();
    };

    beforeEach(() => {
        answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(3, query));
    });

    afterEach(() => dashboard.unmount());

    describe('tasks that run now and have to run again', () => {
        it.each(['processing', 'processing_dirty', 'processing,processing_dirty', 'processing&status=processing_dirty'])(
            'belong to "processing" in the filter (?status=%s)',
            async (status) => {
                await open(`/reactive?status=${status}`);
                expect(reactive().filters.statuses).toEqual(['processing']);
                expect(lastSent('GET', '/reactive/list').query.status).toBe('processing,processing_dirty');
                expect(dashboard.router.currentRoute.value.query).toEqual({ status: 'processing' });

                await reactive().openRetryModal();
                expect(reactive().toShownStatuses(reactive().retryConfirmation.value.filter.status)).toEqual(['processing']);
                await reactive().confirmRetryTasks();
                await settled();
                expect(lastSent('POST', '/reactive/retry').body).toEqual({ status: 'processing,processing_dirty' });
            },
        );

        it('belong to "processing" in the count', async () => {
            const statuses = [
                { _id: 'processing_dirty', count: 2 },
                { _id: 'failed', count: 4 },
                { _id: 'processing', count: 3 },
            ];
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(9, query, statuses));
            await open('/reactive');
            expect(['pending', 'processing', 'completed', 'failed'].map(reactive().getStatusCount)).toEqual([0, 5, 0, 4]);
        });

        it('keeps the other statuses of the URL', async () => {
            await open('/reactive?status=failed,unknown');
            expect(lastSent('GET', '/reactive/list').query.status).toBe('failed,unknown');
        });
    });

    it('refreshes the sidebar and the table after a cron task is triggered', async () => {
        let status = 'idle';
        answer = ({ method, path }) => {
            if (method === 'POST') status = 'scheduled';
            const tasks = [{ _id: 'nightly', id: 'nightly', status }];
            return path === '/info' ? { ...emptyInfo, cronTasks: tasks } : { items: tasks, total: 1 };
        };
        await open('/cron');
        await cron().triggerTask('nightly');
        await settled();
        expect(lastSent('POST', '/cron/trigger').body).toEqual({ taskId: 'nightly' });
        expect(cron().items.value).toMatchObject([{ status: 'scheduled' }]);
        expect(dashboard.store.refreshState.cronTasks.value).toMatchObject([{ status: 'scheduled' }]);
        expect(shownNotices()).toEqual([]);
    });

    it('never replaces newer counts of the sidebar with an older answer', async () => {
        await open('/reactive');
        const answers: Array<(databaseName: string) => void> = [];
        answer = ({ path, query }) =>
            path === '/info' ? new Promise((resolve) => answers.push((databaseName) => resolve({ ...emptyInfo, databaseName }))) : page(3, query);
        const loads = [dashboard.store.fetchInfo(), dashboard.store.fetchInfo()];
        answers[1]('newer');
        await loads[1];
        answers[0]('older');
        await loads[0];
        expect(dashboard.store.refreshState.databaseName.value).toBe('newer');
    });

    it('says why a cron task was not triggered', async () => {
        await open('/cron');
        answer = () => Promise.reject(new Error('No task with id "gone" is registered.'));
        await cron().triggerTask('gone');
        expect(shownNotices()).toEqual([['error', 'Failed to trigger the task gone: API Error 503: No task with id "gone" is registered.']]);
    });

    it('removes a success notice after a while and keeps an error until it is dismissed', async () => {
        await open('/reactive?task=ship');
        answer = ({ method, path, query }) => (method === 'POST' ? { modifiedCount: 1 } : path === '/info' ? emptyInfo : page(1, query));
        await reactive().openRetryModal();
        await act(() => reactive().confirmRetryTasks());
        expect(shownNotices()).toEqual([['success', 'Retry triggered for 1 task']]);

        answer = () => Promise.reject(new Error('down'));
        await reactive().retrySingle('ship', '1');
        await reactive().retrySingle('ship', '1');
        const error = ['error', 'Failed to trigger retry: API Error 503: down'];
        expect(shownNotices()).toEqual([['success', 'Retry triggered for 1 task'], error]);

        timers.forEach(({ callback }) => callback());
        expect(shownNotices()).toEqual([error]);
    });

    describe.each([
        ['reactive tasks', '/reactive', reactive],
        ['cron tasks', '/cron', cron],
    ])('the table of %s', (_name, url, view) => {
        const listPath = `${url}/list`;

        it('loads once when it opens', async () => {
            await open(url);
            expect(sent('GET', listPath)).toHaveLength(1);
        });

        it('keeps the data and shows an error when a refresh fails, until the next success', async () => {
            await open(url);
            const working = answer;
            answer = () => Promise.reject(new Error('Service Unavailable'));
            await refresh();
            expect(view().loadError.value).toBe('API Error 503: Service Unavailable');
            expect(view().items.value).toHaveLength(3);
            expect(shownNotices()).toEqual([]);

            answer = working;
            await refresh();
            expect(view().loadError.value).toBe('');
        });

        it('never replaces a newer answer with an older one', async () => {
            await open(url);
            const answers: Array<(total: number) => void> = [];
            answer = ({ query }) => new Promise((resolve) => answers.push((total) => resolve(page(total, query))));
            const loads = [view().list.load(), view().list.load()];
            answers[1](2);
            await loads[1];
            expect(view().loading.value).toBe(false);
            answers[0](1);
            await loads[0];
            expect(view().list.total.value).toBe(2);
        });

        it('ignores an older answer while a newer request is pending', async () => {
            await open(url);
            const answers: Array<(total: number) => void> = [];
            answer = ({ query }) => new Promise((resolve) => answers.push((total) => resolve(page(total, query))));
            const loads = [view().list.load(), view().list.load()];
            answers[0](1);
            await loads[0];
            expect(view().list.total.value).toBe(3);
            expect(view().loading.value).toBe(true);
            answers[1](2);
            await loads[1];
            expect(view().list.total.value).toBe(2);
        });

        it('ignores the failure of an older request', async () => {
            await open(url);
            const answers: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
            answer = () => new Promise((resolve, reject) => answers.push({ resolve, reject }));
            const loads = [view().list.load(), view().list.load()];
            answers[1].resolve(page(2, {}));
            await loads[1];
            answers[0].reject(new Error('Service Unavailable'));
            await loads[0];
            expect(view().loadError.value).toBe('');
            expect(view().list.total.value).toBe(2);
        });

        it('loads once more when a refresh is asked for during a request, so the answer is newer than the action', async () => {
            await open(url);
            const answers: Array<(total: number) => void> = [];
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : new Promise((resolve) => answers.push((total) => resolve(page(total, query)))));
            const load = view().list.load();
            void dashboard.store.refreshAll();
            await vue.nextTick();
            expect(answers).toHaveLength(1);
            answers[0](1);
            await waitUntil(() => answers.length === 2, { pollIntervalMs: 5 });
            expect(view().list.total.value).toBe(1);
            expect(view().loading.value).toBe(true);
            answers[1](2);
            await load;
            expect(view().list.total.value).toBe(2);
            expect(view().loading.value).toBe(false);
        });

        it('shows every answer when the timer is faster than the server', async () => {
            await open(url);
            const answers: Array<(total: number) => void> = [];
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : new Promise((resolve) => answers.push((total) => resolve(page(total, query)))));
            for (const total of [1, 2]) {
                void dashboard.store.refreshAll({ background: true });
                await waitUntil(() => answers.length === total, { pollIntervalMs: 5 });
                void dashboard.store.refreshAll({ background: true });
                await vue.nextTick();
                answers[total - 1](total);
                await waitUntil(() => !view().loading.value, { pollIntervalMs: 5 });
                expect(view().list.total.value).toBe(total);
            }
            expect(answers).toHaveLength(2);
        });

        it('shows the reason that the API gives', async () => {
            await open(url);
            answer = () => Promise.reject(new Error(JSON.stringify({ error: 'The database is down' })));
            await refresh();
            expect(view().loadError.value).toBe('The database is down');
        });

        it('stays on the next page when an answer for the previous one comes late', async () => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(41, query));
            await open(`${url}?page=2`);
            const answers: Array<(total: number) => void> = [];
            answer = ({ query }) => new Promise((resolve) => answers.push((total) => resolve(page(total, query))));
            const refreshed = view().list.load('refresh');
            view().goToPage(2);
            await waitUntil(() => answers.length === 2, { pollIntervalMs: 5 });
            answers[0](40);
            await refreshed;
            await act(() => answers[1](41));
            expect(currentUrl()).toBe(`${url}?page=3`);
            expect(view().paginationInfo.value).toBe('Showing 41-41 of 41');
            expect(answers).toHaveLength(2);
        });

        it('goes to the last page when the current one is gone', async () => {
            let total = 41;
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(total, query));
            await open(url);
            await act(() => view().goToPage(1));
            await act(() => view().goToPage(2));
            expect(view().paginationInfo.value).toBe('Showing 41-41 of 41');
            expect(currentUrl()).toBe(`${url}?page=3`);

            total = 40;
            await refresh();
            expect(view().paginationInfo.value).toBe('Showing 21-40 of 40');
            expect(view().items.value).toHaveLength(20);
            expect(currentUrl()).toBe(`${url}?page=2`);

            total = 0;
            await refresh();
            expect(view().paginationInfo.value).toBe('Showing 0-0 of 0');
            expect([view().page.value, view().maxPage.value]).toEqual([0, 0]);
            expect(currentUrl()).toBe(url);
        });

        it.each([
            ['2', 'Showing 21-40 of 41', '?page=2'],
            ['3', 'Showing 41-41 of 41', '?page=3'],
            ['4', 'Showing 41-41 of 41', '?page=3'],
            ['1e9', 'Showing 41-41 of 41', '?page=3'],
            ['1', 'Showing 1-20 of 41', ''],
            ['0', 'Showing 1-20 of 41', ''],
            ['-1', 'Showing 1-20 of 41', ''],
            ['1.5', 'Showing 1-20 of 41', ''],
            ['x', 'Showing 1-20 of 41', ''],
            ['', 'Showing 1-20 of 41', ''],
        ])('opens the page %j of the URL', async (pageInUrl, shown, query) => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(41, query));
            await open(`${url}?page=${pageInUrl}`);
            await act(() => undefined);
            expect(view().paginationInfo.value).toBe(shown);
            expect(currentUrl()).toBe(url + query);
        });

        it('keeps the old rows until the last page arrives', async () => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(41, query));
            await open(url);
            const rows: number[] = [];
            const stop = vue.watch(view().items, (items: unknown[]) => rows.push(items.length), { flush: 'sync' });
            await goTo(`${url}?page=99`);
            stop();
            expect(rows).toEqual([1]);
        });

        it('loads again when the user comes back to the same page', async () => {
            await open(`${url}?page=1`);
            await goTo(url === '/cron' ? '/reactive' : '/cron');
            await refresh();
            requests = [];
            await goTo(url);
            expect(sent('GET', listPath)).toHaveLength(1);
        });
    });

    it('reloads the sidebar and the table by the auto refresh', async () => {
        await open('/reactive');
        requests = [];
        dashboard.store.setAutoRefresh(7);
        await act(() => intervals.find(({ delay }) => delay === 7000)!.callback());
        expect(requests.map(({ path }) => path).sort()).toEqual(['/info', '/reactive/list']);
    });

    it('applies a filter that was typed while the timer found a request in flight', async () => {
        await open('/reactive');
        let respond!: (value: unknown) => void;
        answer = () => new Promise((resolve) => (respond = resolve));
        const load = reactive().list.load();
        reactive().filters.errorMessage = 'smtp';
        dashboard.store.refreshState.backgroundTrigger.value++;
        await vue.nextTick();
        respond(page(3, {}));
        await load;
        answer = ({ query }) => page(1, query);
        await act(() => reactive().applyFilters());
        expect(lastSent('GET', '/reactive/list').query.errorMessage).toBe('smtp');
        expect(reactive().list.total.value).toBe(1);
    });

    describe('a filter change', () => {
        beforeEach(async () => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(50, query));
            await open('/reactive?page=2&task=ship');
            requests = [];
        });

        it.each<[string, () => unknown, string, object]>([
            ['a status', () => reactive().toggleStatus('failed'), '/reactive?task=ship&status=failed', { task: 'ship', status: 'failed' }],
            ['the error flag', () => reactive().toggleHasError(), '/reactive?task=ship&hasError=true', { task: 'ship', hasError: 'true' }],
            ['a removed filter', () => reactive().clearFilters(reactive().shownFilters.value), '/reactive', {}],
            [
                'a text',
                () => {
                    reactive().filters.errorMessage = 'smtp';
                    reactive().applyFilters();
                },
                '/reactive?task=ship&errorMessage=smtp',
                { task: 'ship', errorMessage: 'smtp' },
            ],
        ])('by %s loads the first page once', async (_name, change, url, filter) => {
            await act(change);
            expect(requests).toEqual([{ method: 'GET', path: '/reactive/list', query: { limit: '20', skip: '0', ...filter }, body: undefined }]);
            expect(currentUrl()).toBe(url);
        });

        it('that changes nothing loads nothing', async () => {
            await open('/reactive?task=ship');
            requests = [];
            await act(() => reactive().applyFilters());
            expect(requests).toEqual([]);
        });
    });

    describe('the shown filters', () => {
        const shown = () => reactive().shownFilters.value.map(({ label, value }: any) => `${label}: ${value}`);

        it('list every filter of the URL, also an unknown status', async () => {
            await open('/reactive?task=ship&collection=orders&status=failed,processing_dirty,done&sourceDocId=5&errorMessage=smtp&hasError=true');
            expect(shown()).toEqual([
                'Task: ship',
                'Collection: orders',
                'Status: failed',
                'Status: processing',
                'Unknown status: done',
                'Source Doc ID: 5',
                'Error contains: smtp',
                'Has error: yes',
            ]);
            expect(reactive().shownFilters.value.filter(({ unknown }: any) => unknown)).toHaveLength(1);
        });

        it('are empty without a filter', async () => {
            await open('/reactive?page=2');
            expect(shown()).toEqual([]);
        });

        it('can be removed one by one', async () => {
            await open('/reactive?task=ship&collection=orders&status=failed,done&sourceDocId=5&errorMessage=smtp&hasError=true');
            while (shown().length > 0) {
                const [first, ...others] = shown();
                await act(() => reactive().clearFilters([reactive().shownFilters.value[0]]));
                expect(shown()).toEqual(others);
                expect(first).toBeDefined();
            }
            expect(currentUrl()).toBe('/reactive');
        });
    });
});
