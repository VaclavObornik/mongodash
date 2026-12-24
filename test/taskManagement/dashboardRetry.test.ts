import { Binary, Decimal128, Long, ObjectId } from 'mongodb';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';
import { canMountDashboard, mountDashboard } from '../testHelpersDashboard';
import { HttpServer, startHttpServer } from '../testHelpersHttp';

const all = ['charge/p1', 'charge/p2', 'charge/p3', 'charge/p4', 'crm/o1', 'crm/o2', 'crm/o3', 'email/o1', 'email/o2', 'email/o3'];
const failed = ['charge/p1', 'crm/o1', 'email/o1'];
const knownFields = 'task, collection, status, errorMessage, hasError, sourceDocId, _id, all';
const emptyFilterError = 'The filter is empty. To retry every reactive task, including the completed ones, send {"all": true}';

const record = (task: string, sourceDocId: unknown, lastError: string | null = null) => ({
    task,
    sourceDocId,
    lastError,
    status: lastError ? 'failed' : 'completed',
    nextRunAt: null,
    updatedAt: new Date(0),
});

const idsByText: [string, unknown][] = [
    ['1234567890123456512', Long.fromString('1234567890123456512')],
    ['1234567890123456513', Long.fromString('1234567890123456513')],
    ['9223372036854775807', Long.MAX_VALUE],
    ['-9223372036854775808', Long.MIN_VALUE],
    ['1234567890123456800', 1234567890123456800],
    ['1e+30', 1e30],
    ['42', 42],
    ['1.5', 1.5],
    ['8a0c1f5e-2b3d-4c4e-9f60-718293a4b5c6', new Binary(Buffer.from('8a0c1f5e2b3d4c4e9f60718293a4b5c6', 'hex'), 4)],
    ['2026-01-02T03:04:05.678Z', new Date('2026-01-02T03:04:05.678Z')],
    ['6b2ae07d1f0c4a0012345678', new ObjectId('6b2ae07d1f0c4a0012345678')],
    ['order-1', 'order-1'],
];

describe('retry of reactive tasks from the dashboard', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let http: HttpServer;
    let onError: jest.Mock;

    beforeEach(async () => {
        instance = getNewInstance();
        mongodash = instance.mongodash;
        onError = jest.fn();
        instance.setOnError(onError);
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });

        for (const [task, collection] of [
            ['charge', 'payments'],
            ['email', 'orders'],
            ['crm', 'orders'],
        ]) {
            await mongodash.reactiveTask({ task, collection, filter: {}, handler: async () => undefined });
        }
        await mongodash
            .getCollection('payments_tasks')
            .insertMany([record('charge', 'p1', 'Timeout after 5s'), record('charge', 'p2'), record('charge', 'p3'), record('charge', 'p4')]);
        await mongodash
            .getCollection('orders_tasks')
            .insertMany([
                record('email', 'o1', 'Timeout after 10s'),
                record('email', 'o2'),
                record('email', 'o3'),
                record('crm', 'o1', 'Rejected'),
                record('crm', 'o2'),
                record('crm', 'o3'),
            ]);

        http = await startHttpServer((req, res) => mongodash.serveDashboard(req, res));
    });

    afterEach(async () => {
        await http.stop();
        await instance.cleanUpInstance();
        expect(onError).not.toHaveBeenCalled();
    });

    const names = (records: any[]): string[] => records.map(({ task, sourceDocId }) => `${task}/${sourceDocId}`).sort();

    const retried = async () => {
        const changed = ['payments_tasks', 'orders_tasks'].map((name) =>
            mongodash
                .getCollection(name)
                .find({ updatedAt: { $gt: new Date(0) } })
                .toArray(),
        );
        return names((await Promise.all(changed)).flat());
    };

    async function call(path: string, body?: unknown): Promise<{ status: number; body: any }> {
        const response = await fetch(
            `${http.origin}/dashboard/api${path}`,
            body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
        );
        return { status: response.status, body: await response.json() };
    }

    const listUrl = (filter: Record<string, unknown>) => {
        const params = Object.entries(filter).flatMap(([name, value]) => [value].flat().map((item) => [name, String(item)]));
        return `/reactive/list?${new URLSearchParams(params)}`;
    };

    describe('HTTP API', () => {
        it.each<[Record<string, unknown>, string[]]>([
            [{ task: 'charge' }, ['charge/p1', 'charge/p2', 'charge/p3', 'charge/p4']],
            [{ task: ['charge', 'crm'], status: 'failed' }, ['charge/p1', 'crm/o1']],
            [{ collection: 'payments' }, ['charge/p1', 'charge/p2', 'charge/p3', 'charge/p4']],
            [{ collection: 'payments', status: 'failed' }, ['charge/p1']],
            [{ collection: 'unknown' }, []],
            [{ task: 'charge', collection: 'payments' }, ['charge/p1', 'charge/p2', 'charge/p3', 'charge/p4']],
            [{ task: 'charge', collection: 'orders' }, []],
            [{ task: ['charge', 'crm'], collection: 'orders' }, ['crm/o1', 'crm/o2', 'crm/o3']],
            [{ status: 'failed' }, failed],
            [{ status: 'failed,pending' }, failed],
            [{ status: 'failed, completed' }, all],
            [{ status: ['failed', 'completed'] }, all],
            [{ hasError: true }, failed],
            [{ hasError: 'true' }, failed],
            [{ hasError: false }, all.filter((name) => !failed.includes(name))],
            [{ hasError: 'false', collection: 'payments' }, ['charge/p2', 'charge/p3', 'charge/p4']],
            [{ task: 'charge', hasError: true }, ['charge/p1']],
            [{ errorMessage: 'timeout' }, ['charge/p1', 'email/o1']],
            [{ errorMessage: 'timeout', hasError: true }, ['charge/p1', 'email/o1']],
            [{ errorMessage: 'timeout', hasError: false }, []],
            [{ sourceDocId: 'o1' }, ['crm/o1', 'email/o1']],
            [{ sourceDocId: 'o1', collection: 'payments' }, []],
            [{ task: ['charge', 'charge'] }, ['charge/p1', 'charge/p2', 'charge/p3', 'charge/p4']],
        ])('lists and retries the same tasks for %j', async (filter, expected) => {
            const list = await call(listUrl(filter));
            expect(names(list.body.items)).toEqual(expected);
            expect(list.body.total).toBe(expected.length);

            expect(await call('/reactive/retry', filter)).toEqual({ status: 200, body: { modifiedCount: expected.length } });
            expect(await retried()).toEqual(expected);
        });

        it('lists and retries the same task for a record id', async () => {
            const { _id } = (await mongodash.getCollection('orders_tasks').findOne({ task: 'crm', sourceDocId: 'o2' }))!;
            expect(names((await call(listUrl({ _id }))).body.items)).toEqual(['crm/o2']);
            expect(await call('/reactive/retry', { _id })).toEqual({ status: 200, body: { modifiedCount: 1 } });
            expect(await retried()).toEqual(['crm/o2']);
        });

        it('lists and retries the tasks of the source document id 0', async () => {
            await mongodash.getCollection('orders_tasks').insertMany([0, '0', '', false].map((id) => record('crm', id)));
            expect(names((await call(listUrl({ sourceDocId: 0 }))).body.items)).toEqual(['crm/0', 'crm/0']);
            expect(await call('/reactive/retry', { sourceDocId: '0' })).toEqual({ status: 200, body: { modifiedCount: 2 } });
            expect(await retried()).toEqual(['crm/0', 'crm/0']);
        });

        it.each(idsByText)('lists and retries only the task of the source document %s', async (sourceDocId) => {
            const records = mongodash.getCollection<{ _id: string }>('orders_tasks');
            await records.insertMany(idsByText.map(([text, id]) => ({ ...record('crm', id), _id: text })));

            const list = await call(listUrl({ sourceDocId }));
            expect(list.body.items.map((item: { sourceDocId: unknown }) => String(item.sourceDocId))).toEqual([sourceDocId]);
            expect(await call('/reactive/retry', { sourceDocId })).toEqual({ status: 200, body: { modifiedCount: 1 } });
            expect(await records.distinct('_id', { status: 'pending' })).toEqual([sourceDocId]);
        });

        it('finds a Decimal128 that is too large for an int64', async () => {
            const sourceDocId = '9'.repeat(34);
            await mongodash.getCollection('orders_tasks').insertOne(record('crm', Decimal128.fromString(sourceDocId)));
            expect(await call('/reactive/retry', { sourceDocId })).toEqual({ status: 200, body: { modifiedCount: 1 } });
        });

        it.each<[string, (text: string) => unknown]>([
            [' ', Number],
            ['1234567890123456789', Number],
            ['9'.repeat(35), Number],
            ['9'.repeat(400), Number],
            ['5', (text) => new Date(text)],
        ])('does not take "%s" for the id that JavaScript makes of it', async (sourceDocId, convert) => {
            await mongodash.getCollection('orders_tasks').insertOne(record('crm', convert(sourceDocId)));
            expect(await call('/reactive/retry', { sourceDocId })).toEqual({ status: 200, body: { modifiedCount: 0 } });
        });

        describe.each(['task', 'collection', 'status', 'errorMessage', 'hasError', 'sourceDocId', '_id'])('with a blank %s', (field) => {
            it('lists everything', async () => {
                const { status, body } = await call(listUrl({ [field]: '' }));
                expect({ status, total: body.total, items: names(body.items) }).toEqual({ status: 200, total: 10, items: all });
                expect(names((await call(listUrl({ status: 'failed', [field]: '' }))).body.items)).toEqual(field === 'status' ? all : failed);
            });

            it.each(['', null])('refuses the retry (%j)', async (value) => {
                const expected = { status: 400, body: { error: `Empty field: ${field}. Give it a value or leave it out` } };
                expect(await call('/reactive/retry', { [field]: value })).toEqual(expected);
                expect(await call('/reactive/retry', { status: 'failed', [field]: value })).toEqual(expected);
                expect(await call('/reactive/retry', { all: true, [field]: value })).toEqual(expected);
                expect(await retried()).toEqual([]);
            });
        });

        it('lists everything for a form with only blank fields', async () => {
            const { status, body } = await call('/reactive/list?task=&collection=&status=&errorMessage=&hasError=&sourceDocId=&_id=&limit=&skip=');
            expect({ status, items: names(body.items), limit: body.limit }).toEqual({ status: 200, items: all, limit: 50 });
        });

        it.each([[{}], [{ all: false }], [[]]])('rejects %j as an empty filter', async (body) => {
            expect(await call('/reactive/retry', body)).toEqual({ status: 400, body: { error: emptyFilterError } });
            expect(await retried()).toEqual([]);
        });

        it.each([
            [{ task: 'charge', sourceDocFilter: { _id: 'p1' } }, 'sourceDocFilter'],
            [{ all: true, sourceDocFilter: { _id: 'p1' } }, 'sourceDocFilter'],
            [{ status: 'completed', colection: 'payments' }, "colection (did you mean 'collection'?)"],
            [{ taskId: 'charge', owner: 'me' }, "taskId (did you mean 'task'?), owner"],
            [{ status: 'failed', limit: 1, skip: 0 }, 'limit, skip'],
            [[{ status: 'failed' }], '0'],
        ])('rejects the unknown field in %j', async (body, fields) => {
            const error = `Unknown field: ${fields}. Use only: ${knownFields}`;
            expect(await call('/reactive/retry', body)).toEqual({ status: 400, body: { error } });
            expect(await retried()).toEqual([]);
        });

        it.each([
            ['unknown', '"unknown"'],
            ['failed,unknown', '"unknown"'],
            [['failed', 'Failed', 'done'], '"Failed", "done"'],
            ['failed,', '""'],
            [[''], '""'],
        ])('refuses to retry by the unknown status in %j', async (status, unknown) => {
            const error = `Unknown status: ${unknown}. Use only: pending, processing, processing_dirty, completed, failed`;
            expect(await call('/reactive/retry', { task: 'charge', status })).toEqual({ status: 400, body: { error } });
            expect(await retried()).toEqual([]);
        });

        it('ignores an unknown parameter of the list', async () => {
            const { status, body } = await call('/reactive/list?status=failed&colection=payments');
            expect({ status, items: names(body.items) }).toEqual({ status: 200, items: failed });
        });

        it('retries everything when asked for it explicitly', async () => {
            expect(await call('/reactive/retry', { all: true })).toEqual({ status: 200, body: { modifiedCount: 10 } });
            expect(await retried()).toEqual(all);
        });

        it.each([{ status: 'failed' }, { hasError: false }, { collection: 'unknown' }])('rejects "all" together with %j', async (filter) => {
            const expected = { status: 400, body: { error: 'Send either a filter or "all": true, not both' } };
            expect(await call('/reactive/retry', { all: true, ...filter })).toEqual(expected);
            expect(await retried()).toEqual([]);
        });

        it.each([
            [{ hasError: 'yes' }, 'hasError must be true or false'],
            [{ hasError: { $ne: null } }, 'hasError must be true or false'],
            [{ all: 1 }, 'all must be true or false'],
            [{ all: null, status: 'failed' }, 'all must be true or false'],
            [{ status: 'failed', task: false }, 'task must be a string'],
            [{ status: 'failed', collection: 0 }, 'collection must be a string'],
            [{ task: 'charge', status: false }, 'status must be a string'],
            [{ task: 'charge', errorMessage: 0 }, 'errorMessage must be a string'],
            [{ task: 'charge', sourceDocId: 0 }, 'sourceDocId must be a string'],
            [{ task: 'charge', _id: false }, '_id must be a string'],
            [{ collection: { $ne: null } }, 'collection must be a string'],
            [{ task: 'unknown', collection: 'orders' }, "Task 'unknown' not found in registry."],
        ])('rejects %j', async (body, error) => {
            expect(await call('/reactive/retry', body)).toEqual({ status: 400, body: { error } });
            expect(await retried()).toEqual([]);
        });

        it('rejects an unclear hasError in the list', async () => {
            expect(await call('/reactive/list?hasError=1')).toEqual({ status: 400, body: { error: 'hasError must be true or false' } });
        });
    });

    describe('programmatic API', () => {
        it('still retries everything for an empty filter', async () => {
            expect(await mongodash.retryReactiveTasks({})).toEqual({ modifiedCount: 10 });
            expect(await retried()).toEqual(all);
        });

        it('still retries everything for an empty filter in the controller', async () => {
            const controller = new mongodash.OperationalTaskController(mongodash._scheduler);
            expect(await controller.retryReactiveTasks({})).toEqual({ modifiedCount: 10 });
            expect(await retried()).toEqual(all);
        });

        it.each(['', null, undefined])('lists everything for %j in every filter field of the controller, but refuses to retry it', async (blank) => {
            const controller = new mongodash.OperationalTaskController(mongodash._scheduler);
            const fields = ['task', 'collection', 'status', 'errorMessage', 'hasError', 'sourceDocId', '_id'];
            const filter = Object.fromEntries(fields.map((field) => [field, blank])) as object;
            expect(names((await controller.getReactiveTasks(filter)).items)).toEqual(all);
            await expect(controller.retryReactiveTasks(filter)).rejects.toThrow(`Empty field: ${fields.join(', ')}.`);
            expect(await retried()).toEqual([]);
        });

        it.each([/^timeout/i, '^timeout'])('combines errorMessage %s with hasError', async (errorMessage) => {
            expect(await mongodash.countReactiveTasks({ errorMessage, hasError: true })).toBe(2);
            expect(await mongodash.countReactiveTasks({ errorMessage, hasError: false })).toBe(0);
            expect(await mongodash.retryReactiveTasks({ errorMessage, hasError: true })).toEqual({ modifiedCount: 2 });
            expect(await retried()).toEqual(['charge/p1', 'email/o1']);
        });
    });

    (canMountDashboard ? describe : describe.skip)('view', () => {
        let view: any;
        let unmount: () => void;
        let store: any;
        let pendingRequests: number;
        let retryBodies: unknown[];
        let retryResponse: Response | undefined;
        let notices: { value: { kind: string; text: string }[] };

        const open = async (url: string) => {
            pendingRequests = 0;
            retryBodies = [];
            retryResponse = undefined;
            const dashboardFetch = async (path: string, init: RequestInit) => {
                if (init.method === 'POST') retryBodies.push(JSON.parse(init.body as string));
                pendingRequests++;
                try {
                    return (init.method === 'POST' && retryResponse) || (await fetch(http.origin + path, init));
                } finally {
                    pendingRequests--;
                }
            };
            const dashboard = await mountDashboard({
                url,
                globals: {
                    fetch: dashboardFetch,
                    console: { ...console, error: jest.fn() },
                    setTimeout: () => undefined,
                },
            });
            unmount = dashboard.unmount;
            ({ store, notices } = dashboard);
            await waitUntil(() => dashboard.views['ReactiveView.vue'], { intervalMs: 5 });
            view = dashboard.views['ReactiveView.vue'];
            await settled();
        };

        const settled = () => waitUntil(() => pendingRequests === 0 && !view.loading.value, { intervalMs: 5 });

        const shownNotices = () => notices.value.map(({ kind, text }) => [kind, text]);
        const sidebarCount = (name: string) => store.refreshState.reactiveTasks.value.reduce((sum: number, task: any) => sum + task.stats[name], 0);

        const confirm = async () => {
            await view.confirmRetryTasks();
            await settled();
        };

        afterEach(() => unmount());

        it.each<[string, Record<string, unknown>, number]>([
            ['collection=payments', { collection: 'payments' }, 4],
            ['hasError=true', { hasError: 'true' }, 3],
            ['collection=payments&status=failed', { collection: 'payments', status: 'failed' }, 1],
            ['task=charge&hasError=true', { task: 'charge', hasError: 'true' }, 1],
            ['status=failed,pending', { status: 'failed,pending' }, 3],
            ['status=failed&status=pending', { status: 'failed,pending' }, 3],
            ['status=failed', { status: 'failed' }, 3],
            ['errorMessage=timeout&hasError=true', { errorMessage: 'timeout', hasError: 'true' }, 2],
            ['sourceDocId=o1&task=crm', { sourceDocId: 'o1', task: 'crm' }, 1],
        ])('retries exactly the tasks in the table for ?%s', async (query, request, count) => {
            await open(`/reactive?${query}`);
            const shown = names(view.items.value);
            expect(shown).toHaveLength(count);
            expect(view.hasActiveFilters.value).toBe(true);

            await view.openRetryModal();
            expect(view.retryConfirmation.value).toEqual({ filter: request, retryAll: false, total: count });
            expect(await retried()).toEqual([]);

            await confirm();
            expect(retryBodies).toEqual([request]);
            expect(await retried()).toEqual(shown);
            expect(sidebarCount('pending')).toBe(count);
            expect(view.stats.value.statuses).toEqual(expect.arrayContaining([{ _id: 'pending', count }]));
            expect(shownNotices()).toEqual([['success', `Retry triggered for ${count} ${count === 1 ? 'task' : 'tasks'}`]]);
        });

        it('retries everything only after an explicit confirmation when no filter is selected', async () => {
            await open('/reactive');
            expect(view.hasActiveFilters.value).toBe(false);

            await view.openRetryModal();
            expect(view.retryConfirmation.value).toMatchObject({ retryAll: true, total: 10 });
            expect(await retried()).toEqual([]);

            await confirm();
            expect(retryBodies).toEqual([{ all: true }]);
            expect(await retried()).toEqual(all);
        });

        it('confirms the current filter before the debounced table shows it, and keeps it', async () => {
            await open('/reactive');
            view.filters.errorMessage = 'timeout';
            await view.openRetryModal();
            expect(view.list.total.value).toBe(10);
            expect(view.retryConfirmation.value).toEqual({ filter: { errorMessage: 'timeout' }, retryAll: false, total: 2 });

            view.filters.errorMessage = '';
            await confirm();
            expect(retryBodies).toEqual([{ errorMessage: 'timeout' }]);
            expect(await retried()).toEqual(['charge/p1', 'email/o1']);
        });

        it('retries one task and shows why the server refused it', async () => {
            await open('/reactive?task=charge&status=failed');
            const [item] = view.items.value;
            const { task, _id } = item;
            await view.retrySingle(item);
            await settled();
            expect(retryBodies).toEqual([{ task, _id }]);
            expect(await retried()).toEqual(['charge/p1']);
            expect(sidebarCount('pending')).toBe(1);
            expect(sidebarCount('failed')).toBe(2);
            expect(shownNotices()).toEqual([['success', 'Retry triggered for charge (p1)']]);

            await view.retrySingle({ ...item, _id: 'f'.repeat(24) });
            await settled();
            await view.retrySingle({ ...item, task: 'unregistered' });
            expect(shownNotices().slice(1)).toEqual([
                ['error', 'Failed to trigger retry: The task charge (p1) does not exist any more.'],
                ['error', "Failed to trigger retry: Task 'unregistered' not found in registry."],
            ]);
        });

        it('shows why a retry was refused', async () => {
            await open('/reactive?status=failed');
            await view.openRetryModal();
            retryResponse = new Response(JSON.stringify({ error: emptyFilterError }), { status: 400 });
            await confirm();
            expect(shownNotices()).toEqual([['error', `Failed to trigger retry: ${emptyFilterError}`]]);
        });
    });
});
