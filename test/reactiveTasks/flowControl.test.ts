import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { noop } from 'lodash';
import { ObjectId } from 'mongodb';
import { inspect } from 'util';
import { ReactiveTaskHandler } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { createGate, getNewInstance, Instance, waitUntil } from '../testHelpers';

const COLLECTION_NAME = 'test_flow_control_docs';
const TASK_NAME_DEFER = 'test_defer_flow';
const TASK_NAME_THROTTLE = 'test_throttle_flow';
const TASK_NAME_DEFER_DATE = 'test_defer_date';
const TASK_NAME_THROTTLE_DATE = 'test_throttle_date';

const DEFER_MS = 1000;
const THROTTLE_MS = 2000;

describe('Reactive Tasks Flow Control (Defer/Throttle)', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let API: typeof instance.mongodash;
    // Start times of the handler by document id
    let runTimes: Map<string, number[]>;

    const COLLECTIONS = ['_defer', '_throttle', '_defer_date', '_throttle_date'].map((suffix) => COLLECTION_NAME + suffix);

    const recordRun = (docId: unknown) => {
        const times = [...(runTimes.get(String(docId)) ?? []), Date.now()];
        runTimes.set(String(docId), times);
        return times.length;
    };

    const createDeferHandler =
        (getDelay: () => number | Date): ReactiveTaskHandler =>
        async (context) => {
            await context.getDocument();
            if (recordRun(context.docId) === 1) {
                context.deferCurrent(getDelay());
            }
        };

    const createThrottleHandler =
        (getDelay: () => number | Date): ReactiveTaskHandler =>
        async (context) => {
            await context.getDocument();
            recordRun(context.docId);
            context.throttleAll(getDelay());
        };

    beforeAll(async () => {
        instance = getNewInstance();
        API = instance.mongodash;

        // Reduce polling interval for faster tests
        (API._scheduler as any).internalOptions.minPollMs = 10;
        (API._scheduler as any).internalOptions.maxPollMs = 50;

        await instance.initInstance({
            reactiveTaskConcurrency: 5,
            monitoring: { enabled: false },
        });

        const db = API.getMongoClient().db();
        for (const name of COLLECTIONS) {
            await db.createCollection(name);
        }

        await API.reactiveTask({
            collection: COLLECTION_NAME + '_defer',
            task: TASK_NAME_DEFER,
            debounce: 0,
            handler: createDeferHandler(() => DEFER_MS),
        });

        await API.reactiveTask({
            collection: COLLECTION_NAME + '_throttle',
            task: TASK_NAME_THROTTLE,
            debounce: 0,
            handler: createThrottleHandler(() => THROTTLE_MS),
        });

        await API.reactiveTask({
            collection: COLLECTION_NAME + '_defer_date',
            task: TASK_NAME_DEFER_DATE,
            debounce: 0,
            handler: createDeferHandler(() => new Date(Date.now() + DEFER_MS)),
        });

        await API.reactiveTask({
            collection: COLLECTION_NAME + '_throttle_date',
            task: TASK_NAME_THROTTLE_DATE,
            debounce: 0,
            handler: createThrottleHandler(() => new Date(Date.now() + THROTTLE_MS)),
        });

        await API.startReactiveTasks();
    });

    beforeEach(() => {
        runTimes = new Map();
    });

    afterEach(async () => {
        const db = API.getMongoClient().db();
        for (const name of COLLECTIONS) {
            await db.collection(name).deleteMany({});
        }
    });

    afterAll(async () => {
        await instance.cleanUpInstance();
    });

    async function insertDoc(collectionName: string): Promise<ObjectId> {
        const { insertedId } = await API.getMongoClient().db().collection(collectionName).insertOne({});
        return insertedId;
    }

    async function waitForRuns(docId: ObjectId, count: number): Promise<number[]> {
        return waitUntil(
            () => {
                const times = runTimes.get(String(docId)) ?? [];
                return times.length >= count && times;
            },
            { timeoutMs: 10000, message: `${count} run(s) of the task` },
        );
    }

    it.each([
        ['number', COLLECTION_NAME + '_defer'],
        ['Date', COLLECTION_NAME + '_defer_date'],
    ])(
        'should defer a task correctly (deferCurrent - %s)',
        async (_type, collectionName) => {
            const docId = await insertDoc(collectionName);

            const [firstRun, secondRun] = await waitForRuns(docId, 2);
            expect(secondRun).toBeGreaterThanOrEqual(firstRun + DEFER_MS);

            const task = await waitUntil(() =>
                API.getMongoClient()
                    .db()
                    .collection(collectionName + '_tasks')
                    .findOne({ sourceDocId: docId, status: 'completed' }),
            );
            expect(task.attempts).toBe(1); // the deferred run does not count
            expect(task.dueAt.getTime()).toBeLessThanOrEqual(firstRun); // not moved by the deferral
            expect(runTimes.get(String(docId))).toHaveLength(2);
        },
        15000,
    );

    it.each([
        ['number', COLLECTION_NAME + '_throttle'],
        ['Date', COLLECTION_NAME + '_throttle_date'],
    ])(
        'should throttle tasks correctly (throttleAll - %s)',
        async (_type, collectionName) => {
            const [firstRun] = await waitForRuns(await insertDoc(collectionName), 1);

            const [secondRun] = await waitForRuns(await insertDoc(collectionName), 1);
            expect(secondRun).toBeGreaterThanOrEqual(firstRun + THROTTLE_MS);
        },
        15000,
    );

    it('Index Verification: findAndLockNextTask should use efficient index', async () => {
        const query = {
            task: { $in: [TASK_NAME_DEFER] },
            $or: [
                {
                    status: { $in: ['pending', 'processing_dirty'] },
                    nextRunAt: { $lte: new Date(), $type: 'date' },
                },
            ],
        };

        const db = API.getMongoClient().db();
        // Ensure index exists (init created it)
        const explain = await db
            .collection(COLLECTION_NAME + '_defer_tasks')
            .find(query, { sort: { nextRunAt: 1 } })
            .explain();

        const winningPlan = (explain as any).queryPlanner?.winningPlan;
        expect(winningPlan).toBeDefined();

        const hasIxScan = JSON.stringify(winningPlan).includes('"stage":"IXSCAN"');
        expect(hasIxScan).toBe(true);
        expect(JSON.stringify(winningPlan)).not.toContain('"stage":"COLLSCAN"');
    }, 10000);
});

describe('Reactive tasks - deferCurrent() and throttleAll()', () => {
    let instance: Instance;
    let errors: string[];

    beforeEach(async () => {
        errors = [];
        instance = getNewInstance();
        instance.setOnError(({ message }) => errors.push(message));
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency: 2, onInfo: noop });
        instance.mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
    });
    afterEach(() => instance.cleanUpInstance());

    /** Creates one document per value, and its id is the index of the value. */
    async function runWith(values: unknown[], handler: (context: any, value: any) => void) {
        const { mongodash } = instance;
        await mongodash.reactiveTask({
            task: 'invoice',
            collection: 'orders',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 2 },
            handler: async (context) => handler(context, values[Number(context.docId)]),
        });
        await mongodash.reactiveTask({ task: 'mail', collection: 'mails', debounce: 0, handler: async () => undefined });
        await mongodash.startReactiveTasks();
        await mongodash.getCollection<{ _id: number }>('orders').insertMany(values.map((_, _id) => ({ _id })));
        const records = mongodash.getCollection('orders_tasks');
        await waitUntil(async () => (await records.countDocuments({ status: { $in: ['completed', 'failed'] } })) === values.length, { timeoutMs: 10_000 });
        return records.find().sort({ sourceDocId: 1 }).toArray();
    }

    it.each(['deferCurrent', 'throttleAll'])('%s() refuses a wrong value, and other tasks go on', async (method) => {
        const dateOfALibrary = { toISOString: () => '2030-01-01T00:00:00.000Z' };
        const values = ['30', '1m', NaN, Infinity, 1e17, Date.now() + 100, null, undefined, new Date('x'), dateOfALibrary];

        const records = await runWith(values, (context, value) => context[method](value));

        expect(records.map(({ status, attempts }) => [status, attempts])).toEqual(values.map(() => ['failed', 2]));
        const reports = values.map(
            (value) => `Reactive task 'invoice': ${method}() needs a delay in milliseconds (at most 10 years) or a valid Date, not ${inspect(value)}.`,
        );
        expect([...errors].sort()).toEqual([...reports, ...reports].sort());

        await instance.mongodash.getCollection('mails').insertOne({});
        await waitUntil(() => instance.mongodash.getCollection('mails_tasks').findOne({ status: 'completed' }), { message: 'another task ran' });
    });

    it('a time in the past means now', async () => {
        const runs: number[] = [0, 0];

        const records = await runWith([-5, new Date(0)], ({ docId, deferCurrent, throttleAll }, value) => {
            throttleAll(value);
            if (++runs[docId] === 1) deferCurrent(value);
        });

        expect(records.map(({ status, attempts }) => [status, attempts])).toEqual([
            ['completed', 1],
            ['completed', 1],
        ]);
        expect(runs).toEqual([2, 2]);
    });

    it('deferCurrent() does not count when the handler then throws', async () => {
        const [record] = await runWith([0], ({ deferCurrent }) => {
            deferCurrent(0);
            throw new Error('card declined');
        });

        expect(record).toMatchObject({ status: 'failed', attempts: 2, lastError: 'card declined' });
    });

    it.each([
        ['throws', () => Promise.reject(new Error('429'))],
        ['goes on', () => createGate().pass()],
    ])('throttleAll() pauses the task from the call on, also when the handler then %s', async (_name, goOn) => {
        const { mongodash } = instance;
        const source = mongodash.getCollection('orders');
        const starts: number[] = [];
        await mongodash.reactiveTask({
            task: 'invoice',
            collection: 'orders',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '1ms' },
            handler: async ({ throttleAll }) => {
                starts.push(Date.now());
                if (starts.length > 1) return;
                throttleAll(500);
                await goOn();
            },
        });
        await mongodash.startReactiveTasks();

        await source.insertOne({});
        await waitUntil(() => starts.length === 1, { intervalMs: 5 });
        await source.insertOne({});
        await waitUntil(() => starts.length > 1, { intervalMs: 5 });

        expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(500);
    });
});
