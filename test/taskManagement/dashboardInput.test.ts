import { Agent, request } from 'http';
import { Long, MongoClientOptions } from 'mongodb';
import { connect } from 'net';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';
import { HttpServer, startHttpServer } from '../testHelpersHttp';

const { version: driverVersion } = require('mongodb/package.json');

describe('dashboard API input', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let http: HttpServer;
    let onError: jest.Mock;
    let handledRequests: number;

    async function initMongodash(clientOptions: MongoClientOptions = {}) {
        instance = getNewInstance();
        mongodash = instance.mongodash;
        onError = jest.fn();
        instance.setOnError(onError);
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined, clientOptions });
    }

    beforeEach(async () => {
        await initMongodash();

        handledRequests = 0;
        http = await startHttpServer(async (req, res) => {
            await mongodash.serveDashboard(req, res);
            handledRequests++;
        });
    });

    afterEach(async () => {
        await http.stop();
        await instance.cleanUpInstance();
    });

    async function call(path: string, body?: unknown): Promise<{ status: number; body: any }> {
        const headers = { 'Content-Type': 'application/json' };
        const init = body === undefined ? {} : { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) };
        const response = await fetch(`${http.origin}/dashboard/api${path}`, init);
        return { status: response.status, body: await response.json() };
    }

    const query = (params: Record<string, string>) => `?${new URLSearchParams(params)}`;

    describe('cron trigger', () => {
        const countFlagged = () => mongodash.getCollection('cronTasks').countDocuments({ runImmediately: true });

        beforeEach(async () => {
            await mongodash.cronTask('alpha', '1h', async () => undefined);
            await mongodash.cronTask('beta', '1h', async () => undefined);
        });

        it.each([{ $ne: null }, { $gt: '' }, ['alpha'], 5])('rejects %j as taskId and flags no task', async (taskId) => {
            expect(await call('/cron/trigger', { taskId })).toEqual({ status: 400, body: { error: 'taskId must be a string' } });
            expect(await countFlagged()).toBe(0);
        });

        it.each([{}, { taskId: '' }, { taskId: null }])('reports a missing taskId for %j', async (body) => {
            expect(await call('/cron/trigger', body)).toEqual({ status: 400, body: { error: 'taskId is required' } });
        });

        it('reports an unknown task with its message', async () => {
            expect(await call('/cron/trigger', { taskId: 'nope' })).toEqual({
                status: 404,
                body: { error: 'No task with id "nope" is registered.' },
            });
            expect(onError).not.toHaveBeenCalled();
        });

        it('flags only the requested task', async () => {
            expect(await call('/cron/trigger', { taskId: 'beta' })).toEqual({ status: 200, body: { success: true } });
            const flagged = await mongodash.getCollection('cronTasks').find({ runImmediately: true }).toArray();
            expect(flagged.map(({ _id }) => _id)).toEqual(['beta']);
        });

        it('scheduleCronTaskImmediately throws for a non-string id', async () => {
            const { scheduleCronTaskImmediately } = mongodash;
            await expect(scheduleCronTaskImmediately({ $ne: null } as unknown as string)).rejects.toThrow('taskId must be a string or a number');
            await expect(scheduleCronTaskImmediately(undefined as unknown as string)).rejects.toThrow('taskId must be a string or a number');
            await expect(scheduleCronTaskImmediately(123 as unknown as string)).rejects.toThrow('No task with id "123" is registered.');
            expect(await countFlagged()).toBe(0);
        });
    });

    describe('cron search', () => {
        const metacharacters = 'odd.*+?^${}()|[]\\id';

        beforeEach(async () => {
            for (const id of ['report.daily', 'report-daily', 'report-weekly', metacharacters]) {
                await mongodash.cronTask(id, '1h', async () => undefined);
            }
        });

        const search = async (filter: string) => {
            const { status, body } = await call(`/cron/list${query({ filter })}`);
            expect(status).toBe(200);
            return body.items.map((item: { _id: string }) => item._id).sort();
        };

        it('matches the text literally and ignores case', async () => {
            expect(await search('T.DAI')).toEqual(['report.daily']);
            expect(await search('daily')).toEqual(['report-daily', 'report.daily']);
            expect(await search(metacharacters)).toEqual([metacharacters]);
            expect(await search('daily|weekly')).toEqual([]);
            expect(await search('(')).toEqual([metacharacters]);
        });

        it('answers promptly for a pattern with catastrophic backtracking', async () => {
            await mongodash.cronTask(`${'a'.repeat(30)}!`, '1h', async () => undefined);
            const startedAt = Date.now();
            expect(await search('(a+)+$')).toEqual([]);
            expect(Date.now() - startedAt).toBeLessThan(1000);
        });

        it('rejects a repeated filter parameter', async () => {
            expect(await call('/cron/list?filter=a&filter=b')).toEqual({ status: 400, body: { error: 'filter must be a string' } });
        });

        it('ignores sort parameters from the query string', async () => {
            const { status, body } = await call('/cron/list?sort=%24where&sort[field]=%24where&sort[direction]=-1');
            expect(status).toBe(200);
            expect(body.items).toHaveLength(4);
        });

        it('keeps the regular expression filter in getCronTasksList', async () => {
            const { items } = await mongodash.getCronTasksList({ filter: '^REPORT.(daily|weekly)$' });
            expect(items.map(({ _id }) => _id).sort()).toEqual(['report-daily', 'report-weekly', 'report.daily']);
        });
    });

    describe('reactive tasks', () => {
        const records = () => mongodash.getCollection('orders_tasks');
        const pendingIds = async () => (await records().find({ status: 'pending' }).sort({ sourceDocId: 1 }).toArray()).map(({ sourceDocId }) => sourceDocId);

        beforeEach(async () => {
            await mongodash.reactiveTask({ task: 'ship', collection: 'orders', filter: {}, handler: async () => undefined });
            await records().insertMany([
                { task: 'ship', sourceDocId: 'a', status: 'failed', lastError: 'Timeout (5s)', nextRunAt: null },
                { task: 'ship', sourceDocId: 'b', status: 'failed', lastError: 'Timeout 5s', nextRunAt: null },
                { task: 'ship', sourceDocId: 'c', status: 'completed', lastError: null, nextRunAt: null },
            ]);
        });

        it('searches the error message as plain text', async () => {
            const search = async (errorMessage: string) => {
                const { status, body } = await call(`/reactive/list${query({ errorMessage })}`);
                expect(status).toBe(200);
                return body.items.map((item: { sourceDocId: string }) => item.sourceDocId).sort();
            };
            expect(await search('timeout (5s)')).toEqual(['a']);
            expect(await search('timeout')).toEqual(['a', 'b']);
            expect(await search('(')).toEqual(['a']);
            expect(await search('Time.*')).toEqual([]);
        });

        it('retries by the same plain text', async () => {
            expect(await call('/reactive/retry', { errorMessage: 'timeout (5s)' })).toEqual({ status: 200, body: { modifiedCount: 1 } });
            expect(await pendingIds()).toEqual(['a']);
        });

        it.each([
            ['a', 16_384],
            ['(', 8_192],
            ['€', 5_461],
        ])('refuses an error message of %j when it is longer than %d characters', async (character, limit) => {
            const retry = (length: number) => call('/reactive/retry', { errorMessage: character.repeat(length) });
            expect(await retry(limit)).toEqual({ status: 200, body: { modifiedCount: 0 } });
            expect(await retry(limit + 1)).toEqual({ status: 400, body: { error: 'errorMessage is too long' } });
            expect(onError).not.toHaveBeenCalled();
        });

        it('finds an error message with a null character', async () => {
            await records().insertOne({ task: 'ship', sourceDocId: 'd', status: 'failed', lastError: 'Unexpected \0 in the text', nextRunAt: null });
            const { status, body } = await call(`/reactive/list${query({ errorMessage: 'unexpected \0' })}`);
            expect({ status, ids: body.items?.map((item: { sourceDocId: string }) => item.sourceDocId) }).toEqual({ status: 200, ids: ['d'] });
            expect(onError).not.toHaveBeenCalled();
        });

        it('keeps the regular expression filter in getReactiveTasks', async () => {
            const { items } = await mongodash.getReactiveTasks({ errorMessage: '^timeout .?5s' });
            expect(items.map(({ sourceDocId }) => sourceDocId).sort()).toEqual(['a', 'b']);
        });

        it.each([
            ['task', { $ne: null }],
            ['task', { toString: 1 }],
            ['status', { $ne: 'x' }],
            ['status', ['failed', { $ne: 'x' }]],
            ['errorMessage', { $ne: 'x' }],
            ['errorMessage', ['Timeout']],
            ['_id', { $ne: null }],
            ['_id', 5],
            ['sourceDocId', { $ne: null }],
        ])('rejects a retry with %s = %j and resets no task', async (name, value) => {
            expect(await call('/reactive/retry', { [name]: value })).toEqual({ status: 400, body: { error: `${name} must be a string` } });
            expect(await pendingIds()).toEqual([]);
            expect(onError).not.toHaveBeenCalled();
        });

        it.each(['errorMessage', 'sourceDocId'])('rejects a repeated %s parameter in the list', async (name) => {
            expect(await call(`/reactive/list?${name}=a&${name}=b`)).toEqual({ status: 400, body: { error: `${name} must be a string` } });
        });

        it('keeps accepting lists of strings', async () => {
            const { _id } = (await records().findOne({ sourceDocId: 'a' }))!;
            const body = { task: ['ship'], status: ['failed', 'completed'], _id: [String(_id)] };
            expect(await call('/reactive/retry', body)).toEqual({ status: 200, body: { modifiedCount: 1 } });
            expect(await pendingIds()).toEqual(['a']);
        });

        it('reports an unknown task with its message', async () => {
            const expected = { status: 400, body: { error: "Task 'nope' not found in registry." } };
            expect(await call('/reactive/list?task=nope')).toEqual(expected);
            expect(await call('/reactive/retry', { task: 'nope' })).toEqual(expected);
        });
    });

    it.each(['constructor', '__proto__'])('counts the records of a task with the name %s', async (task) => {
        await mongodash.reactiveTask({ task, collection: 'users', filter: {}, handler: async () => undefined });
        const none = { success: 0, failed: 0, processing: 0, pending: 0, error: 0 };
        const getInfo = async () => {
            const { status, body } = await call('/info');
            return { status, tasks: body.reactiveTasks };
        };
        expect(await getInfo()).toEqual({ status: 200, tasks: [{ name: task, collection: 'users', stats: none }] });

        await mongodash.getCollection('users_tasks').insertMany([
            { task, sourceDocId: 1, status: 'completed', lastError: null, nextRunAt: null },
            { task, sourceDocId: 2, status: 'failed', lastError: 'Rejected', nextRunAt: null },
        ]);
        const stats = { ...none, success: 1, failed: 1, error: 1 };
        expect(await getInfo()).toEqual({ status: 200, tasks: [{ name: task, collection: 'users', stats }] });
    });

    describe('int64 values', () => {
        it.each<[MongoClientOptions]>([
            [{}],
            [{ promoteLongs: false }],
            // Older drivers do not know it.
            ...(parseInt(driverVersion) >= 6 ? [[{ useBigInt64: true }] as [MongoClientOptions]] : []),
        ])('are a number, or a text when a number would round them, with the client options %j', async (clientOptions) => {
            await instance.cleanUpInstance();
            await initMongodash(clientOptions);
            await mongodash.reactiveTask({ task: 'ship', collection: 'orders', filter: {}, handler: async () => undefined });
            const [small, large] = ['42', '9007199254740993'].map((text) => Long.fromString(text));
            await mongodash.getCollection('orders_tasks').insertMany(
                [small, large, { shop: small, no: large }].map((sourceDocId) => ({
                    task: 'ship',
                    sourceDocId,
                    status: 'completed',
                    nextRunAt: null,
                    lastSuccess: { durationMs: small },
                })),
            );

            const { status, body } = await call('/reactive/list');
            expect({ status, onError: onError.mock.calls }).toEqual({ status: 200, onError: [] });
            expect(body.items.map(({ sourceDocId }: any) => sourceDocId)).toEqual([42, '9007199254740993', { shop: 42, no: '9007199254740993' }]);
            expect(body.items[0].lastSuccess).toEqual({ durationMs: 42 });
        });
    });

    describe('skip', () => {
        beforeEach(async () => {
            await mongodash.cronTask('alpha', '1h', async () => undefined);
            await mongodash.reactiveTask({ task: 'alpha', collection: 'documents', handler: async () => undefined });
        });

        it.each(['/cron/list', '/reactive/list'])('is capped when it is too large for MongoDB (%s)', async (path) => {
            const response = await call(`${path}?skip=2e21`);

            expect(response).toMatchObject({ status: 200, body: { items: [], offset: Number.MAX_SAFE_INTEGER } });
            expect(onError).not.toHaveBeenCalled();
        });
    });

    describe('errors', () => {
        it.each([
            ['a plain error', {}],
            ['an error with a 5xx status', { statusCode: 503 }],
            ['an error with a non-numeric status', { statusCode: '400' }],
        ])('hides the detail of %s and reports it to onError', async (_name, props) => {
            const original = Object.assign(new Error('connect ECONNREFUSED db-1.internal:27017'), props);
            jest.spyOn(mongodash._scheduler, 'getTaskManager').mockImplementation(() => {
                throw original;
            });

            expect(await call('/reactive/list')).toEqual({ status: 500, body: { error: 'Internal server error' } });
            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0]).toBe(original);
        });

        it.each(['{bad', 'null'])('answers 400 for the body %s', async (body) => {
            expect(await call('/reactive/retry', body)).toEqual({ status: 400, body: { error: 'Invalid JSON body' } });
            expect(onError).not.toHaveBeenCalled();
        });

        it('keeps the connection usable after a body that is too large', async () => {
            const agent = new Agent({ keepAlive: true, maxSockets: 1 });
            const post = (errorMessage: string) =>
                new Promise<number | undefined>((resolve, reject) => {
                    const url = `http://127.0.0.1:${http.port}/dashboard/api/reactive/retry`;
                    const headers = { 'Content-Type': 'application/json' };
                    const req = request(url, { agent, method: 'POST', headers, signal: AbortSignal.timeout(3000) }, (res) => {
                        res.resume().on('end', () => resolve(res.statusCode));
                    });
                    req.on('error', reject);
                    req.end(JSON.stringify({ errorMessage }));
                });

            expect(await post('x'.repeat(1_200_000))).toBe(413);
            expect(await post('x')).toBe(200);
            agent.destroy();
        });

        it('does not report a client that disconnects mid-body', async () => {
            const socket = connect(http.port, '127.0.0.1');
            const received = new Promise<void>((resolve) => http.server.once('request', () => resolve()));
            socket.write(
                'POST /dashboard/api/cron/trigger HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"taskId"',
            );
            await received;
            socket.destroy();

            await waitUntil(() => handledRequests === 1);
            expect(onError).not.toHaveBeenCalled();
        });
    });
});
