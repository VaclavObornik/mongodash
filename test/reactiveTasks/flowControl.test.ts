import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { ObjectId } from 'mongodb';
import { ReactiveTaskHandler } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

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
