import { noop } from 'lodash';
import { createSandbox } from 'sinon';
import { getNewInstance, wait, waitUntil } from '../testHelpers';
import { shiftClientClock } from '../testHelpersClock';

jest.setTimeout(30000);

const HOUR = 60 * 60 * 1000;

describe('waitUntilReactiveTasksIdle', () => {
    const sandbox = createSandbox();
    let sourceCol: any;
    let tasksCol: any;
    let globalsCol: any;
    let instance: ReturnType<typeof getNewInstance>;

    // Dynamic references
    let startReactiveTasks: any;
    let stopReactiveTasks: any;
    let reactiveTask: any;
    let waitUntilReactiveTasksIdle: any;
    let ObjectId: any;

    beforeEach(async () => {
        instance = getNewInstance();
        // Do NOT init yet, we need to setup collections first?
        // No, getNewInstance provides collectionFactory which uses getCollection.
        // We can get collections from mongodash object before init?
        // getCollection usually requires init.
        // BUT getNewInstance's collectionFactory handles it or we use instance.mongodash.getCollection AFTER init.

        // Wait, getNewInstance's initInstance calls init.
        // We passed collectionFactory hook in getNewInstance.

        // Let's Init FIRST.
        await instance.initInstance({
            globalsCollection: 'globals',
            reactiveTaskConcurrency: 2,
            minBatchIntervalMs: 10,
            minPollMs: 10,
        } as any);

        const mongodash = instance.mongodash;

        startReactiveTasks = mongodash.startReactiveTasks;
        stopReactiveTasks = mongodash.stopReactiveTasks;
        reactiveTask = mongodash.reactiveTask;

        // Load helper strictly after resetModules (which happened in getNewInstance)
        // We need to re-require the helper so it binds to the SAME reactiveTasks module instance
        waitUntilReactiveTasksIdle = require('../../src/testing/waitUntilReactiveTasksIdle').waitUntilReactiveTasksIdle;
        ObjectId = require('mongodb').ObjectId;

        sourceCol = mongodash.getCollection('test_idle_source');
        tasksCol = mongodash.getCollection('test_idle_source_tasks');
        globalsCol = mongodash.getCollection('globals');

        // Cleanup
        await sourceCol.deleteMany({});
        await tasksCol.deleteMany({});
        await globalsCol.deleteMany({});
    });

    afterEach(async () => {
        sandbox.restore();
        if (stopReactiveTasks) await stopReactiveTasks();
        await instance.cleanUpInstance();
    });

    // An event still on its way from the database is invisible to the idle check.
    const waitForTaskRecord = (tasks: any, filter = {}) => waitUntil(() => tasks.findOne(filter), { message: 'the task record exists' });

    it('resolves immediately when no tasks exist', async () => {
        await startReactiveTasks();
        await waitUntilReactiveTasksIdle({ stabilityDurationMs: 50 });
    });

    it('waits for a task to complete', async () => {
        let processed = false;
        await reactiveTask({
            task: 'test_idle_task',
            collection: 'test_idle_source',
            handler: async () => {
                await wait(100);
                processed = true;
            },
        });

        await startReactiveTasks();

        // Trigger task
        await sourceCol.insertOne({ _id: new ObjectId(), status: 'new' });
        await waitForTaskRecord(tasksCol);

        // Should wait until processed is true AND system is settled
        await waitUntilReactiveTasksIdle();

        expect(processed).toBe(true);
        const count = await tasksCol.countDocuments({ status: 'pending' });
        expect(count).toBe(0);
    });

    it('waits for cascading tasks (chain reaction)', async () => {
        let stepA = false;
        let stepB = false;

        await reactiveTask({
            task: 'task_A',
            collection: 'test_idle_source',
            filter: { step: 'A' },
            handler: async (_doc: any) => {
                stepA = true;
                // Trigger B via NEW INSERT
                await sourceCol.insertOne({ step: 'B' });
                await waitForTaskRecord(tasksCol, { task: 'task_B' });
            },
        });

        await reactiveTask({
            task: 'task_B',
            collection: 'test_idle_source',
            filter: { step: 'B' },
            handler: async () => {
                await wait(50);
                stepB = true;
            },
        });

        await startReactiveTasks();

        // Start Chain
        await sourceCol.insertOne({ step: 'A' });
        await waitForTaskRecord(tasksCol);

        await waitUntilReactiveTasksIdle();

        expect(stepA).toBe(true);
        expect(stepB).toBe(true);
    });

    it('resolves even if a task fails (current behavior)', async () => {
        instance.setOnError(noop);
        let attempts = 0;
        await reactiveTask({
            task: 'task_fail',
            collection: 'test_idle_source',
            filter: { bg: 'fail' },
            handler: async () => {
                attempts++;
                throw new Error('Task Failed');
            },
            retryPolicy: { maxAttempts: 1, type: 'fixed', interval: '1s' }, // Fail immediately, no retries
        });

        await startReactiveTasks();

        // Trigger task
        await sourceCol.insertOne({ bg: 'fail' });
        await waitForTaskRecord(tasksCol);

        // Should resolve because failed task is not "pending"
        await waitUntilReactiveTasksIdle();

        expect(attempts).toBe(1);
        const count = await tasksCol.countDocuments({ status: 'failed' });
        expect(count).toBe(1);
    });

    it('resolves intentionally if a task is retrying in the distant future', async () => {
        instance.setOnError(noop);
        let attempts = 0;
        await reactiveTask({
            task: 'task_future_retry',
            collection: 'test_idle_source',
            filter: { bg: 'future' },
            debounce: 0,
            handler: async () => {
                attempts++;
                throw new Error('Task Failed');
            },
            retryPolicy: {
                maxAttempts: 5,
                type: 'fixed',
                interval: '1h', // Retry in 1 hour
            },
        });

        await startReactiveTasks();

        // Trigger task
        await sourceCol.insertOne({ bg: 'future' });
        await waitForTaskRecord(tasksCol, { status: 'pending', attempts: 1 });

        // Should RESOLVE because the task is pending but scheduled for 1h later,
        // which is beyond our timeout.
        await waitUntilReactiveTasksIdle({ timeoutMs: 10000, pollIntervalMs: 50 });

        expect(attempts).toBe(1);
    });

    it.each([{ timeoutMs: undefined, stabilityDurationMs: undefined }, { timeoutMs: Infinity }])(
        'waits for a task that is due after the default debounce with %p',
        async (options) => {
            const handler = jest.fn();
            await reactiveTask({ task: 'debounced', collection: 'test_idle_source', handler });
            await startReactiveTasks();
            await sourceCol.insertOne({});
            await waitForTaskRecord(tasksCol, { status: 'pending' });

            await waitUntilReactiveTasksIdle(options);

            expect(handler).toHaveBeenCalledTimes(1);
        },
    );

    it('is idle only after 200 ms of silence by default', async () => {
        const start = Date.now();
        await waitUntilReactiveTasksIdle({ stabilityDurationMs: undefined });
        expect(Date.now() - start).toBeGreaterThanOrEqual(190);
    });

    it('waits for a retry that is due by the date of the test, which is ahead of the server', async () => {
        const errors: string[] = [];
        instance.setOnError((error) => errors.push(error.message));
        const handler = jest.fn().mockRejectedValueOnce(new Error('once'));
        await reactiveTask({ task: 'retried', collection: 'test_idle_source', debounce: 0, retryPolicy: { type: 'fixed', interval: '1s' }, handler });
        await startReactiveTasks();
        shiftClientClock(sandbox, HOUR);
        await sourceCol.insertOne({});
        await waitUntil(() => handler.mock.calls.length > 0, { message: 'the first run has started' });

        await waitUntilReactiveTasksIdle();

        expect(handler).toHaveBeenCalledTimes(2);
        expect(errors).toEqual(['once']);
    });

    it('is not idle while the date of the test is behind the date of the planned tasks', async () => {
        await reactiveTask({ task: 'planned_by_the_server', collection: 'test_idle_source', handler: async () => {} });
        await startReactiveTasks();
        shiftClientClock(sandbox, -HOUR);
        await sourceCol.insertOne({});
        await waitForTaskRecord(tasksCol);

        await expect(waitUntilReactiveTasksIdle({ timeoutMs: 1000 })).rejects.toThrow("Unfinished tasks in 'test_idle_source_tasks': 1.");
    });

    it('waits for a handler that goes on after it has completed its task', async () => {
        let finished = false;
        await reactiveTask({
            task: 'completed_early',
            collection: 'test_idle_source',
            debounce: 0,
            handler: async ({ markCompleted }: any) => {
                await markCompleted();
                await wait(300);
                finished = true;
            },
        });
        await startReactiveTasks();
        await sourceCol.insertOne({});
        await waitForTaskRecord(tasksCol, { status: 'completed' });

        await waitUntilReactiveTasksIdle({ stabilityDurationMs: 0 });

        expect(finished).toBe(true);
    });

    it('is not idle while a task runs whose document has changed again', async () => {
        await reactiveTask({ task: 'changed', collection: 'test_idle_source', handler: async () => {} });
        await tasksCol.insertOne({ task: 'changed', sourceDocId: 1, status: 'processing_dirty', nextRunAt: new Date(Date.now() + HOUR) });

        await expect(waitUntilReactiveTasksIdle({ timeoutMs: 300 })).rejects.toThrow("Unfinished tasks in 'test_idle_source_tasks': 1.");
    });

    it.each([undefined, [{ collection: 'test_idle_source' }]])('is not idle while the planner holds a change, with the whitelist %j', async (whitelist) => {
        sandbox.stub(instance.mongodash._scheduler, 'taskPlannerInstance').get(() => ({ isEmpty: false }));

        await expect(waitUntilReactiveTasksIdle({ timeoutMs: 300, whitelist })).rejects.toThrow('The planner has changes that are not planned yet.');
    });

    describe('Isolation (whitelist)', () => {
        it('should wait for matched entity (via separate collection) and ignore others', async () => {
            let fastTaskProcessed = false;

            // Fast Task on Collection A
            const fastCollection = instance.mongodash.getCollection('test_idle_source_fast');
            await reactiveTask({
                task: 'fast_task',
                collection: 'test_idle_source_fast',
                debounce: 10,
                handler: async () => {
                    await wait(50);
                    fastTaskProcessed = true;
                },
            });

            // Slow Task on Collection B, it ends only when the test says so
            let releaseSlowTask!: () => void;
            const slowTaskGate = new Promise<void>((resolve) => (releaseSlowTask = resolve));
            const slowCollection = instance.mongodash.getCollection('test_idle_source_slow');
            await reactiveTask({
                task: 'slow_task',
                collection: 'test_idle_source_slow',
                debounce: 0,
                handler: () => slowTaskGate,
            });

            try {
                await startReactiveTasks();

                // Insert docs
                await fastCollection.insertOne({ _id: new ObjectId() });
                const slowDoc = { _id: new ObjectId() };
                await slowCollection.insertOne(slowDoc);

                // Wait for tasks creation (approximate, since we have 2 collections)
                // We can check the tasks collections which are likely test_idle_source_fast_tasks and test_idle_source_slow_tasks
                const fastTasksCol = instance.mongodash.getCollection('test_idle_source_fast_tasks');
                const slowTasksCol = instance.mongodash.getCollection('test_idle_source_slow_tasks');

                await waitForTaskRecord(fastTasksCol);
                await waitForTaskRecord(slowTasksCol, { status: 'processing' });

                // Wait ONLY for Fast Collection
                await waitUntilReactiveTasksIdle({
                    whitelist: [{ collection: 'test_idle_source_fast' }],
                });

                expect(fastTaskProcessed).toBe(true);

                expect(await slowTasksCol.findOne({})).toMatchObject({ status: 'processing' });
            } finally {
                releaseSlowTask();
            }
        });

        it('should wait for ALL entities in collection if filter is missing', async () => {
            let processed = false;
            await reactiveTask({
                task: 'sync_doc_all',
                collection: 'test_idle_source',
                handler: async () => {
                    await wait(1000); // Slow task
                    processed = true;
                },
            });

            await startReactiveTasks();

            const docC = { _id: new ObjectId(), name: 'Doc C' };
            await sourceCol.insertOne(docC);

            // Wait for task creation
            await waitForTaskRecord(tasksCol);

            // Wait with whitelist but NO filter -> Should wait for all tasks in this collection
            await waitUntilReactiveTasksIdle({
                whitelist: [{ collection: 'test_idle_source' }],
            });

            expect(processed).toBe(true);
        });
    });
});
