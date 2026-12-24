import { waitUntil } from '../../src/testing/waitUntil';
import { page as browserPage, canMountDashboard, mountDashboard, vue } from '../testHelpersDashboard';

interface SentRequest {
    method: string;
    path: string;
    query: Record<string, string>;
    body?: unknown;
}

(canMountDashboard ? describe : describe.skip)('Dashboard pages (in a light DOM, with stubbed API answers)', () => {
    let requests: SentRequest[];
    let addresses: string[];
    let pendingRequests: number;
    let answer: (request: SentRequest) => unknown;
    let timeLimits: Array<{ delay: number; expire: () => void }>;
    let timers: Map<number, { callback: () => void; delay: number }>;
    let intervals: Map<number, { callback: () => void; delay: number }>;
    let dashboard: Awaited<ReturnType<typeof mountDashboard>>;

    const reactive = () => dashboard.views['ReactiveView.vue'];
    const cron = () => dashboard.views['CronView.vue'];
    const sent = (method: string, path: string) => requests.filter((request) => request.method === method && request.path === path);
    const lastSent = (method: string, path: string) => sent(method, path).pop()!;
    const listRequests = () => requests.filter(({ path }) => path.endsWith('/list'));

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

    const all = (selector: string, parent: any = dashboard.root): any[] => [...parent.querySelectorAll(selector)];
    const textOf = (element: any): string => element.textContent.replace(/\s+/g, ' ').trim();
    const shownRows = () => all('tbody tr').map(textOf);
    const nameOf = (element: any): string => element.getAttribute('aria-label') ?? (textOf(element) || element.title);
    const button = (name: string, parent?: any) => all('button', parent).find((element) => nameOf(element) === name);
    const isDisabled = (element: any): boolean => element.getAttribute('aria-disabled') === 'true';
    const click = (name: string, parent?: any) => act(() => button(name, parent).click());
    const dialog = () => all('dialog')[0];
    const type = (placeholder: string, text: string) => {
        const [input] = all(`input[placeholder="${placeholder}"]`);
        input.value = text;
        input.dispatchEvent(new browserPage.Event('input'));
    };
    const runTimers = () => act(() => timers.forEach(({ callback }) => callback()));
    // The other timers remove the success notices
    const followUps = () => [...timers.values()].map(({ delay }) => delay).filter((delay) => delay !== 6000);
    // The other intervals of the page are clocks
    const autoRefreshes = () => [...intervals.values()].filter(({ delay }) => delay >= 5000);

    const emptyInfo = { databaseName: 'db', reactiveTasks: [], cronTasks: [] };
    const answerLists = (answerList: (request: SentRequest) => unknown) => {
        answer = (request) => (request.path === '/info' ? emptyInfo : answerList(request));
    };
    const row = { task: 't', sourceDocId: 'a', status: 'completed', attempts: 1, nextRunAt: '2100-01-01T00:00:00.000Z', isRegistered: true };
    const page = (total: number, { limit = '20', skip = '0' }: Record<string, string>, statuses: unknown[] = []) => ({
        items: Array.from({ length: Math.max(0, Math.min(Number(limit), total - Number(skip))) }, (_, i) => ({ ...row, _id: `${Number(skip) + i}` })),
        total,
        stats: { statuses, errorCount: 0 },
    });

    const open = async (url: string) => {
        requests = [];
        addresses = [];
        pendingRequests = 0;
        timeLimits = [];
        timers = new Map();
        intervals = new Map();
        let lastTimer = 0;
        const fetch = async (target: string, { method = 'GET', body, signal }: { method?: string; body?: string; signal?: AbortSignal }) => {
            const isAborted = new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
            const { origin, pathname, searchParams } = new URL(target, browserPage.location.href);
            addresses.push(origin + pathname);
            const request = { method, path: pathname.replace('/dashboard/api', ''), query: Object.fromEntries(searchParams), body: body && JSON.parse(body) };
            requests.push(request);
            pendingRequests++;
            try {
                const answered = await Promise.race([answer(request), isAborted]);
                return answered instanceof Response ? answered : new Response(JSON.stringify(answered));
            } catch (error) {
                if (signal?.aborted) throw error;
                return new Response((error as Error).message, { status: 503, statusText: 'Service Unavailable' });
            } finally {
                pendingRequests--;
            }
        };
        dashboard = await mountDashboard({
            url,
            globals: {
                fetch,
                AbortSignal: {
                    timeout: (delay: number) => {
                        const controller = new AbortController();
                        timeLimits.push({ delay, expire: () => controller.abort(new DOMException('signal timed out', 'TimeoutError')) });
                        return controller.signal;
                    },
                },
                console: { ...console, error: jest.fn() },
                setTimeout: (callback: () => void, delay: number) => {
                    timers.set(++lastTimer, { callback, delay });
                    return lastTimer;
                },
                clearTimeout: (id: number) => timers.delete(id),
                setInterval: (callback: () => void, delay: number) => {
                    intervals.set(++lastTimer, { callback, delay });
                    return lastTimer;
                },
                clearInterval: (id: number) => intervals.delete(id),
            },
        });
        await waitUntil(() => (url.startsWith('/cron') ? cron() : reactive()), { pollIntervalMs: 5 });
        await settled();
    };

    beforeEach(() => {
        answer = ({ method, path, query }) => (method === 'POST' ? { modifiedCount: 1 } : path === '/info' ? emptyInfo : page(3, query));
    });

    afterEach(() => {
        dashboard.unmount();
        expect(dashboard.warnings).toEqual([]);
    });

    describe('the address of the page', () => {
        const usualAddress = browserPage.location.href;
        afterEach(() => browserPage.happyDOM.setURL(usualAddress));

        it.each([
            ['http://localhost/', 'http://localhost/api'],
            ['http://localhost/dashboard', 'http://localhost/dashboard/api'],
            ['http://localhost/dashboard/', 'http://localhost/dashboard/api'],
            ['http://localhost//evil.example/dashboard/', 'http://localhost/evil.example/dashboard/api'],
        ])('%s sends the requests below it, never to another host', async (pageAddress, api) => {
            browserPage.happyDOM.setURL(pageAddress);
            await open('/reactive');
            expect(addresses.sort()).toEqual([`${api}/info`, `${api}/reactive/list`]);
        });
    });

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
            const counts = all('.filter-toggle').map(textOf).slice(0, 4);
            expect(counts).toEqual(['pending 0', 'processing 5', 'completed 0', 'failed 4']);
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
    });

    it('keeps the old counts in the sidebar and says so when they cannot be loaded, until the next success', async () => {
        const withPending = (pending: number) => ({ ...emptyInfo, reactiveTasks: [{ name: 'ship', collection: 'orders', stats: { pending } }] });
        const sidebar = () => ({ alerts: all('.sidebar [role=alert]').map(textOf), counts: all('.stat-badge').map(textOf) });
        answer = ({ path, query }) => (path === '/info' ? withPending(7) : page(3, query));
        await open('/reactive');
        expect(sidebar()).toEqual({ alerts: [], counts: ['7'] });

        answer = ({ path, query }) => (path === '/info' ? Promise.reject(new Error('down')) : page(3, query));
        await click('Refresh');
        const alert = 'Failed to load the overview. These numbers can be old. API Error 503: down';
        expect(sidebar()).toEqual({ alerts: [alert], counts: ['7'] });
        expect(all('.main-content [role=alert]')).toEqual([]);

        answer = ({ path, query }) => (path === '/info' ? withPending(8) : page(3, query));
        await click('Refresh');
        expect(sidebar()).toEqual({ alerts: [], counts: ['8'] });
    });

    it('has one request for the sidebar at a time, and one more after an action', async () => {
        await open('/reactive');
        const answers: Array<(databaseName: string) => void> = [];
        answer = ({ path, query }) =>
            path === '/info' ? new Promise((resolve) => answers.push((databaseName) => resolve({ ...emptyInfo, databaseName }))) : page(3, query);
        const { refreshAll, refreshState } = dashboard.store;
        const loads = [refreshAll({ background: true }), refreshAll({ background: true }), refreshAll()];
        await vue.nextTick();
        expect(answers).toHaveLength(1);
        answers[0]('older');
        await waitUntil(() => answers.length === 2, { pollIntervalMs: 5 });
        expect(refreshState.databaseName.value).toBe('older');
        void refreshAll({ background: true });
        answers[1]('newer');
        await Promise.all(loads);
        expect(refreshState.databaseName.value).toBe('newer');
        expect(answers).toHaveLength(2);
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
        await reactive().retrySingle({ task: 'ship', _id: '1' });
        await reactive().retrySingle({ task: 'ship', _id: '1' });
        const error = ['error', 'Failed to trigger retry: API Error 503: down'];
        expect(shownNotices()).toEqual([['success', 'Retry triggered for 1 task'], error]);

        timers.forEach(({ callback }) => callback());
        expect(shownNotices()).toEqual([error]);
    });

    it('keeps the three newest notices, which can be dismissed one by one or all at once', async () => {
        await open('/reactive');
        answer = ({ body }) => Promise.reject(new Error((body as { _id: string })._id));
        const shown = () => all('.notice-text').map((notice) => textOf(notice).split(': ').pop());
        await reactive().retrySingle({ task: 't', _id: '1' });
        await act(() => undefined);
        expect(button('Dismiss all')).toBeUndefined();

        for (const id of ['2', '3', '4']) await reactive().retrySingle({ task: 't', _id: id });
        await act(() => undefined);
        expect(shown()).toEqual(['2', '3', '4']);
        await act(() => all('.notice-dismiss')[1].click());
        expect(shown()).toEqual(['2', '4']);
        await click('Dismiss all');
        expect(shown()).toEqual([]);
        expect(browserPage.document.activeElement).toBe(all('.notice-area')[0]);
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

        it.each<[string, () => unknown]>([
            [
                'another filter',
                () => {
                    type('Search ID...', 'night');
                    return act(() => view().applyFilters());
                },
            ],
            ['another page', () => click('Next')],
        ])('loads the counts in the sidebar together with the table for %s', async (_name, change) => {
            answerLists(({ query }) => page(41, query));
            await open(url);
            expect(sent('GET', '/info')).toHaveLength(1);

            const reactiveTasks = [{ name: 'ship', collection: 'orders', stats: { pending: 7 } }];
            answer = ({ path, query }) => (path === '/info' ? { ...emptyInfo, reactiveTasks } : page(41, query));
            requests = [];
            await change();
            expect(requests.map(({ path }) => path).sort()).toEqual(['/info', listPath].sort());
            expect(all('.stat-badge').map(textOf)).toEqual(['7']);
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

        it('gives up every request without an answer after two minutes, so that the next refresh loads the table', async () => {
            await open(url);
            const working = answer;
            answer = () => new Promise(() => undefined);
            timeLimits = [];
            const refreshed = act(() => dashboard.store.refreshAll());
            await waitUntil(() => pendingRequests === 2, { pollIntervalMs: 5 });
            expect(timeLimits.map(({ delay }) => delay)).toEqual([120_000, 120_000]);
            timeLimits.forEach(({ expire }) => expire());
            await refreshed;
            expect(view().loadError.value).toBe('The server did not answer in 2 minutes.');

            answer = working;
            await refresh();
            expect(view().loadError.value).toBe('');
        });

        it('waits for the answer to an action without a time limit', async () => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(1, query));
            await open(url);
            answer = () => new Promise(() => undefined);
            timeLimits = [];
            button(url === '/cron' ? 'Run Now' : 'Retry now').click();
            await waitUntil(() => pendingRequests === 1, { pollIntervalMs: 5 });
            expect(timeLimits).toEqual([]);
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

        it('says that the login may have expired when a login page answers', async () => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(1, query));
            await open(url);
            answer = () => new Response('<!DOCTYPE html>\n<h1>Login</h1>');
            await click(url === '/cron' ? 'Run Now' : 'Retry now');
            await refresh();
            expect(view().loadError.value).toBe('The server did not answer with JSON. Your login may have expired: reload the page.');
            expect(shownNotices()).toEqual([['error', expect.stringMatching(/^Failed to trigger .*: The server did not answer with JSON/)]]);
        });

        it('gives the reason of a connection that breaks during the answer', async () => {
            await open(url);
            answer = () => new Response(new ReadableStream({ start: (body) => body.error(new TypeError('network error')) }));
            await refresh();
            expect(view().loadError.value).toBe('network error');
        });

        it.each([
            ['a proxy page', '<html>\n<h1>502 Bad Gateway</h1>', 'API Error 503: Service Unavailable'],
            ['an error that is not a text', '{"error":{"code":5}}', 'API Error 503: Service Unavailable'],
            ['no text', '', 'API Error 503: Service Unavailable'],
            ['a long text of more lines', 'no\n  route '.repeat(100), `API Error 503: ${'no route '.repeat(34).slice(0, 300)}…`],
        ])('shows a short reason for %s', async (_name, body, shown) => {
            await open(url);
            answer = () => Promise.reject(new Error(body));
            await refresh();
            expect(all('.load-error').map(textOf)[0]).toContain(` ${shown}`);
        });

        it('stays on the next page when an answer for the previous one comes late', async () => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(41, query));
            await open(`${url}?page=2`);
            const answers: Array<(total: number) => void> = [];
            answerLists(({ query }) => new Promise((resolve) => answers.push((total) => resolve(page(total, query)))));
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

        it('keeps a page change that an answer for the page before would undo', async () => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(41, query));
            await open(`${url}?page=2`);
            const answers: Array<(total: number) => void> = [];
            answerLists(({ query }) => new Promise((resolve) => answers.push((total) => resolve(page(total, query)))));
            const refreshed = view().list.load('refresh');
            answers[0](40);
            view().goToPage(2);
            await refreshed;
            await waitUntil(() => answers.length === 2, { pollIntervalMs: 5 });
            await act(() => answers[1](41));
            expect(currentUrl()).toBe(`${url}?page=3`);
            expect(view().paginationInfo.value).toBe('Showing 41-41 of 41');
        });

        it('goes one page back from a linked page before the first answer', async () => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(0, query));
            await open(url);
            const answers: Array<() => void> = [];
            answerLists(({ query }) => new Promise((resolve) => answers.push(() => resolve(page(60, query)))));
            await dashboard.router.push(`${url}?page=3`);
            await waitUntil(() => answers.length === 1, { pollIntervalMs: 5 });
            view().goToPage(1);
            await waitUntil(() => answers.length === 2, { pollIntervalMs: 5 });
            await act(() => answers.forEach((send) => send()));
            expect(currentUrl()).toBe(`${url}?page=2`);
            expect(view().paginationInfo.value).toBe('Showing 21-40 of 60');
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
            ['1e20', 'Showing 1-20 of 41', ''],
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

        it.each([
            ['another page', (query: string) => `${url}?${query}`],
            ['a corrected page', (query: string) => `${url}?${query}&page=0`],
        ])('loads once for a link to %s', async (_name, link) => {
            await open(link(url === '/cron' ? 'filter=night' : 'task=ship'));
            await act(() => undefined);
            expect(sent('GET', listPath)).toHaveLength(1);
        });

        it('never asks for a page that does not exist', async () => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(41, query));
            await open(url);
            requests = [];
            await act(() => view().goToPage(99));
            await act(() => view().goToPage(-1));
            expect(listRequests().map(({ query }) => query.skip)).toEqual(['40', '0']);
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

        it.each([
            ['', () => undefined],
            [', also after a refresh in the meantime', refresh],
        ])('loads again when the user comes back to the same page%s', async (_name, meanwhile) => {
            await open(`${url}?page=1`);
            await goTo(url === '/cron' ? '/reactive' : '/cron');
            await meanwhile();
            requests = [];
            await goTo(url);
            expect(sent('GET', listPath)).toHaveLength(1);
        });

        it('leaves the URL of the other view alone', async () => {
            await open(url);
            type('Search ID...', 'abc');
            const other = url === '/cron' ? '/reactive?task=ship&page=2' : '/cron?filter=night&page=2';
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(41, query));
            requests = [];
            await goTo(other);
            await act(() => view().applyFilters());
            expect(currentUrl()).toBe(other);
            expect(sent('GET', listPath)).toEqual([]);
        });

        it.each(['trigger', 'backgroundTrigger'])('is not filtered by an unfinished text (%s of the refresh)', async (trigger) => {
            await open(url);
            requests = [];
            type('Search ID...', 'night');
            await act(() => dashboard.store.refreshState[trigger].value++);
            type('Search ID...', '');
            await runTimers();
            expect(requests.map(({ query }) => query)).toEqual([{ limit: '20', skip: '0' }]);
        });

        it.each<[string, string, () => unknown]>([
            ['Back', '?page=3', () => act(() => dashboard.router.back())],
            ['a link', '?page=2', () => goTo(`${url}?page=2`)],
        ])('forgets an unfinished text after %s', async (_name, query, leave) => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(100, query));
            await open(`${url}?page=3`);
            await goTo(url);
            type('Search ID...', 'night');
            requests = [];
            await leave();
            await runTimers();
            expect(currentUrl()).toBe(url + query);
            expect(all('input[placeholder="Search ID..."]')[0].value).toBe('');
            expect(listRequests().map(({ query }) => query)).toEqual([{ limit: '20', skip: query === '?page=3' ? '40' : '20' }]);
        });

        it('starts a new filter at its first page, also when the user goes on before it is applied', async () => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(100, query));
            await open(`${url}?page=2`);
            type('Search ID...', 'night');
            requests = [];
            await click('Next');
            await runTimers();
            expect(currentUrl()).toBe(`${url}?${url === '/cron' ? 'filter' : 'sourceDocId'}=night`);
            expect(listRequests().map(({ query }) => query.skip)).toEqual(['0']);
        });

        it('filters by a typed text once, after the last key', async () => {
            await open(`${url}?page=1`);
            requests = [];
            for (const text of ['a', 'ab', 'abc']) type('Search ID...', text);
            expect(timers.size).toBe(1);
            await runTimers();
            expect(listRequests().map(({ query }) => query.sourceDocId ?? query.filter)).toEqual(['abc']);
        });

        it('has buttons for the next and the previous page', async () => {
            answer = ({ path, query }) => (path === '/info' ? emptyInfo : page(41, query));
            await open(`${url}?page=2`);
            await click('Next');
            expect(currentUrl()).toBe(`${url}?page=3`);
            expect(textOf(all('.pagination')[0])).toContain('Showing 41-41 of 41');
            expect(button('Next').disabled).toBe(true);
            await click('Previous');
            await click('Previous');
            expect(currentUrl()).toBe(url);
            expect(button('Previous').disabled).toBe(true);
        });
    });

    it.each<[string, () => unknown]>([
        ['auto refresh', () => act(() => autoRefreshes()[0].callback())],
        ['button Refresh', () => click('Refresh')],
    ])('reloads the sidebar and the table by the %s', async (_name, reload) => {
        await open('/reactive');
        dashboard.store.setAutoRefresh(7);
        requests = [];
        await reload();
        expect(requests.map(({ path }) => path).sort()).toEqual(['/info', '/reactive/list']);
    });

    it('counts the time to the next auto refresh from the last one, not from an action', async () => {
        await open('/reactive');
        const { lastTick } = dashboard.store.refreshState;
        const opened = lastTick.value;
        dashboard.store.setAutoRefresh(7);
        const start = lastTick.value;
        expect(start).not.toBe(opened);
        await act(() => dashboard.store.refreshAfterAction());
        expect(lastTick.value).toBe(start);
        await act(() => autoRefreshes()[0].callback());
        expect(lastTick.value).not.toBe(start);
    });

    describe('the settings', () => {
        const shownSettings = () => {
            const { autoRefresh, intervalSeconds, timezone, locale } = dashboard.store.refreshState;
            return { autoRefresh: autoRefresh.value && intervalSeconds.value, timezone: timezone.value, locale: locale.value };
        };

        it('have a select in the header for the auto refresh, which has one timer or none', async () => {
            await open('/reactive');
            const delays = ['10', '30', '0'].map((seconds) => {
                const [select] = all('.auto-refresh-select');
                select.value = seconds;
                select.dispatchEvent(new browserPage.Event('change'));
                return autoRefreshes().map(({ delay }) => delay);
            });
            expect(delays).toEqual([[10_000], [30_000], []]);
        });

        it('stay after a reload of the page', async () => {
            await open('/reactive');
            const first = dashboard;
            first.store.setAutoRefresh(30);
            first.store.setTimezone('utc');
            first.store.setLocale('cs-CZ');

            await open('/reactive');
            expect(shownSettings()).toEqual({ autoRefresh: 30, timezone: 'utc', locale: 'cs-CZ' });
            expect(autoRefreshes().map(({ delay }) => delay)).toEqual([30_000]);
            first.unmount();
        });

        it('of another version are ignored', async () => {
            const stored = { version: '1', autoRefreshSeconds: 5, timezone: 'utc', locale: 'cs-CZ' };
            browserPage.localStorage.setItem('mongodash_prefs', JSON.stringify(stored));
            await open('/reactive');
            expect(shownSettings()).toEqual({ autoRefresh: false, timezone: 'local', locale: 'auto' });
        });

        it.each([
            ['utc', 'UTC'],
            ['local', undefined],
        ])('choose the time zone of the shown times (%s)', async (timezone, timeZone) => {
            await open('/reactive');
            const toLocaleString = jest.spyOn(Date.prototype, 'toLocaleString').mockReturnValue('shown time');
            dashboard.store.setTimezone(timezone);
            expect(dashboard.store.formatDateTime('2026-06-01T12:30:00.000Z')).toBe('shown time');
            const [, options] = toLocaleString.mock.lastCall!;
            toLocaleString.mockRestore();
            expect(options!.timeZone).toBe(timeZone);
        });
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
            ['a status', () => button('failed 0').click(), '/reactive?task=ship&status=failed', { task: 'ship', status: 'failed' }],
            ['the error flag', () => button('has error (0)').click(), '/reactive?task=ship&hasError=true', { task: 'ship', hasError: 'true' }],
            ['a removed filter', () => all('.filter-chip')[0].click(), '/reactive', {}],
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
            expect(listRequests()).toEqual([{ method: 'GET', path: '/reactive/list', query: { limit: '20', skip: '0', ...filter }, body: undefined }]);
            expect(currentUrl()).toBe(url);
        });

        it('by a status marks its button', async () => {
            const pressed = () => all('.filter-toggle[aria-pressed=true]').map(textOf);
            await click('failed 0');
            await click('completed 0');
            expect(pressed()).toEqual(['completed 0', 'failed 0']);
            await click('failed 0');
            expect(pressed()).toEqual(['completed 0']);
        });

        it('that changes nothing loads nothing', async () => {
            await goTo('/reactive?task=ship');
            requests = [];
            await act(() => reactive().applyFilters());
            expect(requests).toEqual([]);
        });
    });

    it('has no older load that ends the loading of a newer one', async () => {
        await open('/reactive');
        const answers: Array<(value: string) => void> = [];
        const request = () => new Promise<string>((resolve) => answers.push(resolve));
        const { loading, load } = dashboard.loadModule('useLoader.ts').useLoader(request, (value: string) => value === 'gone' && void load());
        const first = load();
        answers[0]('gone');
        await first;
        expect(loading.value).toBe(true);
        answers[1]('found');
        await load('background');
        expect(loading.value).toBe(false);
        expect(answers).toHaveLength(2);
    });

    describe('the retry dialog', () => {
        beforeEach(() => {
            answer = ({ method, path, query }) => (method === 'POST' ? { modifiedCount: 2 } : path === '/info' ? emptyInfo : page(2, query));
        });

        it.each([
            ['/reactive?task=ship', 'Retry Matching', 'Retry now', { task: 'ship' }],
            ['/reactive', 'Retry All', 'Retry all tasks', { all: true }],
        ])('retries the tasks of %s after a confirmation', async (url, open_, confirm, body) => {
            const showModal = jest.spyOn(browserPage.HTMLDialogElement.prototype, 'showModal');
            await open(url);
            await click(open_);
            expect(showModal).toHaveBeenCalledTimes(1);
            showModal.mockRestore();
            expect(textOf(dialog())).toMatch(/(Matching tasks|Tasks to retry): 2/);
            expect(sent('POST', '/reactive/retry')).toEqual([]);

            await click(confirm, dialog());
            expect(dialog()).toBeUndefined();
            expect(sent('POST', '/reactive/retry').map((request) => request.body)).toEqual([body]);
            expect(all('[role=status]').map(textOf)).toEqual(['Retry triggered for 2 tasks×']);
            expect(followUps()).toEqual([1000, 3000, 10_000, 30_000]);
        });

        it.each<[string, () => unknown]>([
            ['Cancel', () => click('Cancel', dialog())],
            ['the close button', () => click('Close', dialog())],
            ['Esc', () => act(() => dialog().close())],
        ])('is closed by %s without a retry', async (_name, close) => {
            await open('/reactive');
            await click('Retry All');
            await close();
            expect(dialog()).toBeUndefined();
            expect(sent('POST', '/reactive/retry')).toEqual([]);
        });

        it.each<[string, boolean, string, string, number]>([
            ['is closed by a click beside it', false, 'dialog', 'dialog', 1],
            ['stays open when a text selection ends beside it', true, 'dialog p', 'dialog', 1],
            ['stays open when a text selection starts beside it', true, 'dialog', 'dialog p', 1],
            ['stays open when a double click ends beside it', true, 'dialog', 'dialog', 2],
        ])('%s', async (_name, staysOpen, pressed, released, detail) => {
            await open('/reactive');
            await click('Retry All');
            const send = (type: string, selector: string) => all(selector)[0].dispatchEvent(new browserPage.MouseEvent(type, { bubbles: true, detail }));
            await act(() => {
                send('mousedown', pressed);
                send('mouseup', released);
                send('click', 'dialog');
            });
            expect(all('dialog')).toHaveLength(staysOpen ? 1 : 0);
        });

        it('does not open when the user leaves while the tasks are counted, and works again after the return', async () => {
            await open('/reactive?task=ship');
            const working = answer;
            let respond!: () => void;
            answer = (request) => (request.query.limit === '1' ? new Promise((resolve) => (respond = () => resolve(working(request)))) : working(request));
            button('Retry Matching').click();
            await waitUntil(() => Boolean(respond), { pollIntervalMs: 5 });
            void dashboard.router.push('/cron');
            await waitUntil(() => cron(), { pollIntervalMs: 5 });
            await act(() => respond());
            await goTo('/reactive?task=ship');
            expect(dialog()).toBeUndefined();

            answer = working;
            await click('Retry Matching');
            expect(dialog().open).toBe(true);
        });

        it('is gone when the user leaves with it open', async () => {
            await open('/reactive');
            await click('Retry All');
            await goTo('/cron');
            await goTo('/reactive');
            expect(dialog()).toBeUndefined();
        });

        it('does not open when the tasks cannot be counted, and says why', async () => {
            await open('/reactive');
            answer = () => Promise.reject(new Error('down'));
            await click('Retry All');
            expect(dialog()).toBeUndefined();
            expect(all('[role=alert]').map(textOf)).toEqual(['Failed to count the tasks: API Error 503: down×']);
            await click('Dismiss');
            expect(shownNotices()).toEqual([]);
        });
    });

    it('says in the row and in the sidebar that a triggered cron task runs now', async () => {
        const task = (id: string, status: string) => ({ _id: id, id, status, nextRunAt: '2100-01-01T00:00:00.000Z', isRegistered: true, lastRun: null });
        const tasks = [task('nightly', 'scheduled'), task('hourly', 'idle')];
        answer = ({ path }) => (path === '/info' ? { ...emptyInfo, cronTasks: tasks } : { items: tasks, total: 2 });
        await open('/cron');
        expect(shownRows().map((row) => row.includes('Scheduled to run now'))).toEqual([true, false]);
        expect(all('.sidebar-link').map((link) => textOf(link).includes('runs now'))).toEqual([true, false]);
    });

    it('says in the row that a cron task should run already', async () => {
        const items = ['2020', '2100'].map((year) => ({
            _id: year,
            status: 'idle',
            nextRunAt: `${year}-01-01T00:00:00.000Z`,
            isRegistered: true,
            lastRun: null,
        }));
        answer = ({ path }) => (path === '/info' ? emptyInfo : { items, total: 2 });
        await open('/cron');
        expect(shownRows().map((row) => row.includes('Should run already'))).toEqual([true, false]);
    });

    describe.each([
        ['/reactive', 'Retry now', '/reactive/retry', { task: 't', _id: '1' }, 'Retry triggered for t (a)', 'processing'],
        ['/cron', 'Run Now', '/cron/trigger', { taskId: '1' }, 'Triggered the task 1', 'running'],
    ])('the button of a row (%s)', (url, label, path, body, notice, runningStatus) => {
        const rowButton = (index: number) => button(label, all('tbody tr')[index]);
        const clickRow = (index: number, detail: number) => rowButton(index).dispatchEvent(new browserPage.MouseEvent('click', { bubbles: true, detail }));

        it('acts on the task of its row and names it', async () => {
            await open(url);
            await act(() => clickRow(1, 1));
            expect(sent('POST', path).map((request) => request.body)).toEqual([body]);
            expect(shownNotices()).toEqual([['success', notice]]);
        });

        it('is followed by a few more reloads, which show the end of the run', async () => {
            await open(url);
            const afterRun = answer;
            answer = (request) => {
                const answered: any = afterRun(request);
                answered.items?.forEach((item: any) => (item.status = runningStatus));
                return answered;
            };
            await act(() => clickRow(1, 1));
            expect(shownRows()[1]).toContain('Running now');
            answer = afterRun;
            await runTimers();
            expect(shownRows()[1]).not.toContain('Running now');
        });

        it('starts the reloads after an action again when another action follows', async () => {
            await open(url);
            await act(() => clickRow(1, 1));
            expect(followUps()).toEqual([1000, 3000, 10_000, 30_000]);
            await act(() => clickRow(2, 1));
            expect(followUps()).toEqual([1000, 3000, 10_000, 30_000]);
        });

        it('ignores the second click of a double click, which can hit another row', async () => {
            await open(url);
            await act(() => clickRow(1, 1));
            await act(() => clickRow(2, 2));
            expect(sent('POST', path).map((request) => request.body)).toEqual([body]);
        });

        it('ignores a click before the answer to the last one', async () => {
            await open(url);
            await act(() => {
                clickRow(1, 1);
                clickRow(1, 1);
            });
            expect(sent('POST', path)).toHaveLength(1);
            await act(() => clickRow(1, 1));
            expect(sent('POST', path)).toHaveLength(2);
        });

        it.each([
            [true, 'ignores a held'],
            [false, 'accepts a pressed'],
        ])('(repeat: %s) %s Enter key', async (repeat) => {
            await open(url);
            const keydown = new browserPage.KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true });
            rowButton(1).dispatchEvent(keydown);
            expect(keydown.defaultPrevented).toBe(repeat);
        });
    });

    describe.each([
        ['/reactive', 'Retry now', '/reactive/retry', { task: 't', _id: '1' }, 'pending'],
        ['/cron', 'Run Now', '/cron/trigger', { taskId: '1' }, 'running'],
    ])('the button in the details (%s)', (url, label, path, body, nextStatus) => {
        const statusOf = () => textOf(all('dt', dialog()).find((term) => textOf(term) === 'Status').nextElementSibling);

        beforeEach(async () => {
            let status = 'failed';
            answer = ({ method, path, query }) => {
                if (method === 'POST') status = nextStatus;
                return path === '/info' ? emptyInfo : { ...page(3, query), items: [{ ...row, _id: '1', status }] };
            };
            await open(`${url}?detail=1`);
        });

        it('acts on the shown task, and the dialog stays open with the new state', async () => {
            expect(statusOf()).toBe('failed');
            await click(label, dialog());
            expect(sent('POST', path).map((request) => request.body)).toEqual([body]);
            expect(currentUrl()).toBe(`${url}?detail=1`);
            expect(statusOf()).toBe(nextStatus);
            expect(isDisabled(button(label, dialog()))).toBe(nextStatus === 'running');
        });

        it('shows a failure in the dialog', async () => {
            const working = answer;
            answer = (request) => (request.method === 'POST' ? Promise.reject(new Error('down')) : working(request));
            await click(label, dialog());
            expect(all('.notice', dialog()).map(textOf)).toEqual([expect.stringMatching(/^Failed to trigger .*: API Error 503: down/)]);
            expect(statusOf()).toBe('failed');
        });

        it('comes after the close button, which gets the focus, so that a second Enter does not start the task', () => {
            expect(all('button', dialog()).map(nameOf).slice(0, 2)).toEqual(['Close', label]);
        });
    });

    it.each([
        ['/reactive', 'Retry now', '/reactive?task=other'],
        ['/cron', 'Run Now', '/cron?filter=other'],
    ])('has no row button for rows of another filter (%s)', async (url, label, filtered) => {
        await open(url);
        const rowButtons = () => all('tbody tr').map((tableRow) => isDisabled(button(label, tableRow)));
        const working = answer;
        const answers: Array<() => void> = [];
        answer = (request) => (request.path === '/info' ? emptyInfo : new Promise((resolve) => answers.push(() => resolve(working(request)))));

        void dashboard.router.push(filtered);
        await waitUntil(() => answers.length === 1, { pollIntervalMs: 5 });
        expect(rowButtons()).toEqual([true, true, true]);
        button(label).click();
        expect(requests.filter(({ method }) => method === 'POST')).toEqual([]);
        await act(() => answers[0]());
        expect(rowButtons()).toEqual([false, false, false]);

        answer = () => Promise.reject(new Error('Service Unavailable'));
        await refresh();
        expect(rowButtons()).toEqual([false, false, false]);
        await goTo(url);
        expect(rowButtons()).toEqual([true, true, true]);
    });

    it.each([
        [1, 'success', 'Retry triggered for t ({"shop":7})'],
        [0, 'error', 'Failed to trigger retry: The task t ({"shop":7}) does not exist any more.'],
    ])('says whether the task still existed when it was retried (%i), and loads the list again', async (modifiedCount, kind, text) => {
        const items = [{ ...row, _id: '1', sourceDocId: { shop: 7 } }];
        answer = ({ method, path }) => (method === 'POST' ? { modifiedCount } : path === '/info' ? emptyInfo : { ...page(1, {}), items });
        await open('/reactive');
        await click('Retry now');
        expect(shownNotices()).toEqual([[kind, text]]);
        expect(sent('GET', '/reactive/list')).toHaveLength(2);
    });

    it('triggers the cron task of the clicked row, unless it runs', async () => {
        const items = ['idle', 'failed', 'running', 'locked', 'scheduled'].map((status) => ({ ...row, _id: `${status}-task`, status }));
        answer = ({ path }) => (path === '/info' ? emptyInfo : { items, total: items.length });
        await open('/cron');
        const buttons = all('tbody tr').map((tableRow) => button('Run Now', tableRow));
        expect(buttons.map(isDisabled)).toEqual([false, false, true, true, false]);
        await act(() => buttons.forEach((element) => element.click()));
        const triggered = ['idle-task', 'failed-task', 'scheduled-task'].map((taskId) => ({ taskId }));
        expect(sent('POST', '/cron/trigger').map(({ body }) => body)).toEqual(triggered);
    });

    it.each([
        ['hourly', '/cron?filter=hourly'],
        ['orders', '/reactive?collection=orders'],
        ['ship', '/reactive?task=ship'],
        ['Cron Tasks', '/cron'],
        ['Reactive Tasks', '/reactive'],
    ])('opens the tasks of "%s" from the sidebar', async (name, url) => {
        const reactiveTasks = [
            { name: 'bill', collection: 'invoices', stats: {} },
            { name: 'ship', collection: 'orders', stats: {} },
        ];
        const cronTasks = ['nightly', 'hourly'].map((id) => ({ id, status: 'idle' }));
        answer = ({ path, query }) => (path === '/info' ? { ...emptyInfo, reactiveTasks, cronTasks } : page(1, query));
        await open('/reactive?hasError=true');
        const link = all('.sidebar a').find((element) => textOf(element).replace('•', '') === name);
        await act(() => link.click());
        expect(currentUrl()).toBe(url);
    });

    describe('the sidebar', () => {
        const stats = { pending: 3, processing: 1, success: 4, failed: 2, error: 5 };
        const reactiveTasks = [
            { name: 'ship', collection: 'orders', stats },
            { name: 'bill', collection: 'orders', stats: {} },
        ];
        const cronTasks = ['failed', 'running'].map((status) => ({ id: `${status}-task`, status }));

        beforeEach(() => {
            answer = ({ path, query }) => (path === '/info' ? { ...emptyInfo, reactiveTasks, cronTasks } : page(1, query));
        });

        it('shows the reactive tasks first', async () => {
            await open('/cron');
            expect(all('.sidebar-title-link').map(textOf)).toEqual(['Reactive Tasks', 'Cron Tasks']);
        });

        it('shows a collection with the name of a built-in property', async () => {
            const names = ['constructor', '__proto__', 'orders'];
            const tasks = names.map((collection) => ({ name: `watch ${collection}`, collection, stats: {} }));
            answer = ({ path, query }) => (path === '/info' ? { ...emptyInfo, reactiveTasks: tasks } : page(1, query));
            await open('/reactive');
            expect(all('.collection-title-link').map(textOf)).toEqual(names);
            expect(all('.link-label').map(textOf)).toEqual(tasks.map(({ name }) => name));
        });

        it('says what its numbers and marks mean, not only by a color', async () => {
            await open('/reactive');
            const badges = all('.sidebar .stat-badge, .sidebar .status-badge');
            const names = ['Failed', 'Running', '3 pending', '1 processing', '4 completed', '2 failed', '5 with an error'];
            expect(badges.map((badge) => badge.getAttribute('aria-label')).sort()).toEqual(names.sort());
            expect(badges.map((badge) => badge.title).sort()).toEqual(names.sort());
        });

        it.each([
            ['/reactive', 'Reactive Tasks'],
            ['/reactive?status=failed', 'Reactive Tasks'],
            ['/reactive?collection=orders', 'orders'],
            ['/reactive?task=ship', 'ship'],
            ['/cron', 'Cron Tasks'],
            ['/cron?filter=failed-task', 'failed-task'],
        ])('marks one link as the current page of %s', async (url, name) => {
            await open(url);
            const current = all('[aria-current=page]').map(textOf);
            expect(current).toEqual([expect.stringContaining(name)]);
            expect(all('.sidebar .active').map(textOf)).toEqual(current);
        });
    });

    it.each([
        ['/reactive?sourceDocId=5&errorMessage=smtp', 0, '/reactive?errorMessage=smtp'],
        ['/reactive?sourceDocId=5&errorMessage=smtp', 1, '/reactive?sourceDocId=5'],
        ['/cron?filter=night', 0, '/cron'],
    ])('clears only its own text (%s, text %i)', async (url, index, cleared) => {
        await open(url);
        await act(() => all('.filter-clear-btn')[index].click());
        expect(currentUrl()).toBe(cleared);
    });

    describe('the detail of a reactive task', () => {
        const record = (id: string) => ({ _id: id, task: 'ship', sourceDocId: `doc-${id}`, status: 'failed', attempts: 2, nextRunAt: null });
        const rows = ['1', '2'].map(record);
        let details: Record<string, object>;

        beforeEach(() => {
            details = {};
            const reactiveTasks = [
                { name: 'bill', collection: 'invoices', stats: {} },
                { name: 'ship', collection: 'orders', stats: {} },
            ];
            answer = ({ path, query }) => {
                if (path === '/info') return { ...emptyInfo, reactiveTasks };
                if (!query._id) return { items: rows, total: 50, stats: { statuses: [], errorCount: 0 } };
                const items = query._id === 'gone' ? [] : [{ ...record(query._id), attempts: 3, ...details[query._id] }];
                return { items, total: items.length, stats: { statuses: [], errorCount: 0 } };
            };
        });

        it.each<[string, () => void]>([
            ['a click on the row', () => all('tbody tr:nth-child(2) td')[2].click()],
            ['the link in the row', () => all('.detail-link')[1].click()],
        ])('opens by %s, keeps the list and is in the URL', async (_name, openDetail) => {
            const showModal = jest.spyOn(browserPage.HTMLDialogElement.prototype, 'showModal');
            await open('/reactive?status=failed&page=2');
            requests = [];
            await act(openDetail);
            expect(showModal).toHaveBeenCalledTimes(1);
            showModal.mockRestore();
            expect(currentUrl()).toBe('/reactive?status=failed&page=2&detail=2');
            expect(requests.map(({ path, query }) => [path, query])).toEqual([['/reactive/list', { _id: '2', limit: '1' }]]);
            expect(textOf(dialog())).toContain('Source Doc IDdoc-2');

            requests = [];
            await act(() => dialog().close());
            expect(dialog()).toBeUndefined();
            expect(currentUrl()).toBe('/reactive?status=failed&page=2');
            expect(requests).toEqual([]);
        });

        it.each(['Retry now', 'Copy ID'])('is not opened by the button "%s" of the row', async (name) => {
            await open('/reactive');
            await click(name);
            expect(dialog()).toBeUndefined();
        });

        it('applies an unfinished search when it opens', async () => {
            await open('/reactive?page=2');
            type('Search ID...', 'doc');
            await vue.nextTick();
            requests = [];
            await act(() => all('.detail-link')[0].click());
            await runTimers();
            expect(currentUrl()).toBe('/reactive?sourceDocId=doc&detail=1');
            expect(
                listRequests()
                    .map(({ query }) => query._id ?? query.skip)
                    .sort(),
            ).toEqual(['0', '1']);
        });

        it('has links that open it in another tab', async () => {
            await open('/reactive?status=failed');
            expect(all('.detail-link').map((link) => link.getAttribute('href'))).toEqual(['1', '2'].map((id) => `/reactive?status=failed&detail=${id}`));
        });

        it('shows the row at once, before the answer', async () => {
            await open('/reactive');
            let respond!: (value: unknown) => void;
            answer = () => new Promise((resolve) => (respond = resolve));
            reactive().select('1');
            await waitUntil(() => dialog(), { pollIntervalMs: 5 });
            expect(textOf(dialog())).toContain('Attempts2');
            await act(() => respond({ items: [{ ...record('1'), attempts: 4 }], total: 1 }));
            expect(textOf(dialog())).toContain('Attempts4');
        });

        it('opens from a link, also for a task on another page', async () => {
            await open('/reactive?detail=99');
            expect(textOf(dialog())).toContain('Source Doc IDdoc-99');
            expect(currentUrl()).toBe('/reactive?detail=99');
        });

        it('says that the task does not exist', async () => {
            await open('/reactive?detail=gone');
            expect(textOf(dialog())).toMatch(/does not exist/);
        });

        it('closes when the user leaves the page, and opens again with the link', async () => {
            await open('/reactive?detail=1');
            await goTo('/cron');
            expect(dialog()).toBeUndefined();
            expect(reactive().selected.value).toBe('');
            expect(currentUrl()).toBe('/cron');
            await goTo('/reactive?detail=2');
            expect(textOf(dialog())).toContain('Source Doc IDdoc-2');
        });

        it.each(['trigger', 'backgroundTrigger'])('is loaded again by the %s of the refresh, but only while it is open', async (trigger) => {
            await open('/reactive?detail=1');
            requests = [];
            await act(() => dashboard.store.refreshState[trigger].value++);
            expect(requests.map(({ query }) => query._id)).toEqual(expect.arrayContaining([undefined, '1']));

            await act(() => reactive().select(''));
            requests = [];
            await act(() => dashboard.store.refreshState[trigger].value++);
            expect(requests.map(({ query }) => query._id)).toEqual([undefined]);
        });

        it('shows the fields, the full error as text and the newest run first', async () => {
            const lastError = `<img src=x onerror=alert(1)> ${'long '.repeat(200)}end`;
            const executionHistory = [
                { at: '2026-01-01T00:00:00.000Z', status: 'completed', durationMs: 11 },
                { at: '2026-01-02T00:00:00.000Z', status: 'failed', durationMs: 22, error: 'Timeout <b>' },
            ];
            details['1'] = { lastError, executionHistory };
            await open('/reactive?detail=1');
            expect(all('dt', dialog()).map(textOf)).toEqual([
                ...['Task', 'Collection', 'Source Doc ID', 'Status', 'Attempts'],
                ...['First planned for', 'Next run', 'Last start', 'Last completed', 'Failing since'],
            ]);
            expect(all('dd', dialog()).slice(0, 5).map(textOf)).toEqual(['ship', 'orders', 'doc-1', 'failed', '3']);
            expect(all('pre', dialog()).map((element) => element.textContent)).toEqual([lastError, 'Timeout <b>']);
            expect(all('img, b', dialog())).toEqual([]);
            const runs = all('li', dialog()).map(textOf);
            expect(runs).toEqual([expect.stringMatching(/^failed.*took 22 ms/), expect.stringMatching(/^completed.*took 11 ms/)]);
        });

        it.each([
            ['doc-1', 'doc-1'],
            [{ shop: 7, order: 'a' }, '{"shop":7,"order":"a"}'],
        ])('copies the id %j', async (sourceDocId, copied) => {
            details['1'] = { sourceDocId };
            await open('/reactive?detail=1');
            await click('Copy ID', dialog());
            expect(await browserPage.navigator.clipboard.readText()).toBe(copied);
        });

        it('shows a failed copy in the dialog, because the page behind it cannot be used', async () => {
            await open('/reactive?detail=1');
            jest.spyOn(browserPage.navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('denied'));
            await click('Copy ID', dialog());
            expect(all('.notice', dialog()).map(textOf)).toEqual(['Failed to copy the id: denied×']);
            await click('Dismiss', dialog());
            expect(shownNotices()).toEqual([]);
            expect(dialog().open).toBe(true);
        });

        it.each([
            ['processing', 'Statusprocessing', '-'],
            ['processing_dirty', 'Statusprocessingruns again', '-'],
            ['pending', 'Statuspending', expect.stringContaining('2026')],
        ])('shows the next run only for a task that waits (%s)', async (status, shownStatus, nextRun) => {
            details['1'] = { status, nextRunAt: '2026-01-02T12:00:00.000Z' };
            await open('/reactive?detail=1');
            expect(textOf(dialog())).toContain(shownStatus);
            expect(textOf(all('dd', dialog())[6])).toEqual(nextRun);
            expect(textOf(dialog())).toContain('No run is recorded yet.');
        });
    });

    describe('the detail of a cron task', () => {
        const error = `<img src=x onerror=alert(1)> ${'long '.repeat(200)}end`;
        const finished = { startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.500Z', durationMs: 1500, error };
        const unfinished = { startedAt: '2026-01-01T00:00:00.000Z', finishedAt: null, error: null };
        const newestRuns: Record<string, object | null> = { 'nightly-report': null, report: finished, import: unfinished };

        beforeEach(() => {
            const nextRunAt = '2100-01-01T00:00:00.000Z';
            const tasks = Object.entries(newestRuns).map(([_id, lastRun]) => ({ _id, status: 'failed', nextRunAt, isRegistered: true, lastRun }));
            answer = ({ path, query }) => {
                const items = tasks.filter(({ _id }) => _id.includes(query.filter ?? ''));
                return path === '/info' ? emptyInfo : { items, total: items.length };
            };
        });

        it('opens from a link with the task that has exactly this id', async () => {
            await open('/cron?filter=nightly&detail=report');
            expect(shownRows()).toHaveLength(1);
            expect(textOf(all('dd', dialog())[0])).toBe('report');
            await act(() => dialog().close());
            expect(currentUrl()).toBe('/cron?filter=nightly');
        });

        it('finds a task whose id is contained in more than 500 other ids', async () => {
            const others = Array.from({ length: 600 }, (_, i) => ({ _id: `report-${i}`, status: 'idle', isRegistered: true, lastRun: null }));
            const tasks = [...others, { _id: 'report', status: 'failed', isRegistered: true, lastRun: finished }];
            answer = ({ path, query }) => {
                const matching = tasks.filter(({ _id }) => _id.includes(query.filter ?? ''));
                const items = matching.slice(Number(query.skip), Number(query.skip) + Number(query.limit));
                return path === '/info' ? emptyInfo : { items, total: matching.length };
            };
            await open('/cron?detail=report');
            expect(textOf(all('dd', dialog())[0])).toBe('report');
            expect(
                sent('GET', '/cron/list')
                    .filter(({ query }) => query.limit === '500')
                    .map(({ query }) => query.skip),
            ).toEqual(['0', '500']);
        });

        it('opens by a click on the row and by its link', async () => {
            await open('/cron');
            await act(() => all('tbody tr:nth-child(2) td')[1].click());
            expect(currentUrl()).toBe('/cron?detail=report');
            await click('Close', dialog());
            await act(() => all('.detail-link')[2].click());
            expect(currentUrl()).toBe('/cron?detail=import');
        });

        it.each([
            ['report', ['Duration1500 ms', 'Last runsfailed', 'took 1500 ms<img src=x onerror=alert(1)>', 'long end']],
            ['import', ['Last end-Duration-', 'Last runsno resultstarted']],
            ['nightly-report', ['Last start-Last end-Duration-', 'No run is recorded yet.']],
        ])('shows the last run of "%s", also when an instance of 2.x answers', async (id, expected) => {
            await open(`/cron?detail=${id}`);
            expected.forEach((text) => expect(textOf(dialog())).toContain(text));
            expect(all('img', dialog())).toEqual([]);
        });

        it.each([
            ['running', [/^runningstarted .* ago$/, /^no resultstarted .* ago$/]],
            ['scheduled', [/^no resultstarted .* ago$/, /^no resultstarted .* ago$/]],
        ])('shows its last runs, and which of them has no result (%s)', async (status, unfinishedRuns) => {
            const successful = { ...finished, durationMs: 11, error: null };
            const lastRuns = [unfinished, unfinished, successful, { ...finished, error: 'Timeout <b>' }];
            const task = { _id: 'report', status, nextRunAt: '2100-01-01T00:00:00.000Z', isRegistered: true, lastRun: unfinished, lastRuns };
            answer = ({ path }) => (path === '/info' ? emptyInfo : { items: [task], total: 1 });
            await open('/cron?detail=report');
            const shownRuns = all('li', dialog()).map(textOf);
            const finishedRuns = [/^completed\d.* took 11 ms$/, /^failed\d.* took 1500 msTimeout <b>$/];
            expect(shownRuns).toEqual([...unfinishedRuns, ...finishedRuns].map((shown) => expect.stringMatching(shown)));
            expect(all('pre', dialog()).map(textOf)).toEqual(['Timeout <b>']);
        });
    });

    describe.each([
        ['reactive', '/reactive', 'Attempts'],
        ['cron', '/cron', 'Last start'],
    ])('the detail of a %s task that cannot be loaded', (_name, url, field) => {
        const row = { _id: 'a', task: 'ship', sourceDocId: 'doc-a', attempts: 2, status: 'failed', nextRunAt: '2100-01-01T00:00:00.000Z', lastRun: null };
        const working = ({ path }: SentRequest) => (path === '/info' ? emptyInfo : { items: [row], total: 1, stats: { statuses: [], errorCount: 0 } });
        const failing = (request: SentRequest) => {
            const isDetail = request.query._id || request.query.limit === '500';
            return isDetail ? Promise.reject(new Error(JSON.stringify({ error: 'Internal server error' }))) : working(request);
        };
        const alerts = () => all('[role=alert]', dialog()).map(textOf).filter(Boolean);

        beforeEach(() => (answer = failing));

        it('says so when it is opened from a link, and can be loaded again', async () => {
            await open(`${url}?detail=a`);
            expect(alerts()).toEqual([expect.stringMatching(/^Failed to load the details\. Internal server error/)]);
            expect(textOf(dialog())).not.toMatch(/does not exist/);
            await click('Try again');
            expect(alerts()).toHaveLength(1);
            answer = working;
            await click('Try again');
            expect(alerts()).toEqual([]);
            expect(textOf(dialog())).toContain(field);
        });

        it('keeps the data of the row and says that it can be old', async () => {
            await open(url);
            await act(() => all('.detail-link')[0].click());
            expect(alerts()).toEqual([expect.stringMatching(/^This data can be old\..* Internal server error/)]);
            expect(textOf(dialog())).toContain(field);
        });

        it('does not show the error of the previous task', async () => {
            await open(`${url}?detail=a`);
            await act(() => dialog().close());
            answer = () => new Promise(() => undefined);
            (url === '/cron' ? cron() : reactive()).select('b');
            await waitUntil(() => dialog(), { pollIntervalMs: 5 });
            expect(alerts()).toEqual([]);
            expect(textOf(dialog())).toContain('Loading…');
        });
    });

    it.each(['/reactive', '/cron'])('shortens a long id and a long error in the rows of %s, with the full text in the tooltip', async (url) => {
        const [id, error] = ['id', 'error'].map((text) => `${text} `.repeat(500));
        const row = { _id: id, task: 'ship', sourceDocId: id, status: 'failed', nextRunAt: '2100-01-01T00:00:00.000Z', isRegistered: true };
        const items = [{ ...row, lastError: error, lastRun: { startedAt: row.nextRunAt, finishedAt: row.nextRunAt, error } }];
        answer = ({ path }) => (path === '/info' ? emptyInfo : { items, total: 1, stats: { statuses: [], errorCount: 0 } });
        await open(url);
        const shortened = all('tbody .clamped');
        expect(shortened.map(textOf)).toEqual([id.trim(), error.trim()]);
        expect(shortened.map((element) => element.closest('[title]').title)).toEqual([id, error]);
    });

    it('shows and hides the sidebar by a button, and remembers it in the browser tab', async () => {
        await open('/reactive');
        const isOpen = () => [all('.sidebar')[0].classList.contains('open'), all('.sidebar-toggle')[0].getAttribute('aria-expanded')];
        expect(isOpen()).toEqual([false, 'false']);
        await click('Show the tasks');
        expect(isOpen()).toEqual([true, 'true']);

        const first = dashboard;
        await open('/cron');
        expect(isOpen()).toEqual([true, 'true']);
        await click('Hide the tasks');
        expect(isOpen()).toEqual([false, 'false']);
        first.unmount();
    });

    describe('the shown filters', () => {
        const chips = (kind = '') => all(`.filter-bar .filter-chip${kind}`);
        const shown = (kind?: string) => chips(kind).map((chip) => textOf(chip).replace(' ×', ''));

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
            expect(shown('.unknown')).toEqual(['Unknown status: done']);
        });

        it('are empty without a filter', async () => {
            await open('/reactive?page=2');
            expect(shown()).toEqual([]);
            expect(textOf(all('.filter-bar')[0])).toBe('Filters:none');
        });

        it('can be removed one by one', async () => {
            await open('/reactive?task=ship&collection=orders&status=failed,done&sourceDocId=5&errorMessage=smtp&hasError=true');
            while (shown().length > 0) {
                const [, ...others] = shown();
                await act(() => chips()[0].click());
                expect(shown()).toEqual(others);
                expect(browserPage.document.activeElement).toBe(all('.filter-bar')[0]);
            }
            expect(currentUrl()).toBe('/reactive');
        });

        it('can be removed all at once', async () => {
            await open('/reactive?task=ship&status=failed');
            await click('Clear all');
            expect(shown()).toEqual([]);
            expect(currentUrl()).toBe('/reactive');
        });
    });
});
