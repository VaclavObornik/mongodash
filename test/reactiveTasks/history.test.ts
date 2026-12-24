import { noop } from 'lodash';
import { Collection, Document, ObjectId } from 'mongodb';
import { createSandbox } from 'sinon';
import { CODE_REACTIVE_TASK_FINISHED } from '../../src';
import { ReactiveTaskRepository } from '../../src/reactiveTasks/ReactiveTaskRepository';
import { ReactiveTaskRetryStrategy } from '../../src/reactiveTasks/ReactiveTaskRetryStrategy';
import { ReactiveTaskInternal, ReactiveTaskRecord } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';
import { getMetric } from '../testHelpersReactive';

describe('ReactiveTask History', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let repository: ReactiveTaskRepository<any>;
    let tasksCollection: Collection<ReactiveTaskRecord<any>>;
    let sourceCollection: Collection<Document>;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({
            onInfo: noop,
        });
        tasksCollection = instance.mongodash.getCollection('history_tasks');
        sourceCollection = instance.mongodash.getCollection('history_source');
        repository = new ReactiveTaskRepository(tasksCollection);
        await repository.initPromise;
    }, 10000);

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    const sandbox = createSandbox();
    afterEach(() => sandbox.verifyAndRestore());

    function createTaskDef(overrides: Partial<ReactiveTaskInternal<Document>> = {}): ReactiveTaskInternal<Document> {
        return {
            task: 'history-task',
            sourceCollection: sourceCollection,
            tasksCollection: tasksCollection,
            initPromise: Promise.resolve(),
            debounce: 100,
            retryStrategy: new ReactiveTaskRetryStrategy({ type: 'fixed', interval: '100ms', maxAttempts: 5 }),
            handler: async (_context: any) => {
                // noop
            },
            ...overrides,
        } as any;
    }

    it('should track lastSuccess and executionHistory', async () => {
        const doc = { _id: new ObjectId(), value: 1 };
        const taskDef = createTaskDef();
        const taskId = new ObjectId();

        await tasksCollection.insertOne({
            _id: taskId,
            task: taskDef.task,
            sourceDocId: doc._id,
            status: 'processing', // simulating it was locked
            attempts: 1,
            nextRunAt: new Date(Date.now() + 5000),
            dueAt: new Date(),
            createdAt: new Date(),
            updatedAt: new Date(),
            lastObservedValues: null,
            lastError: null,
        } as any);

        const taskRecord = (await tasksCollection.findOne({ _id: taskId }))!;

        // 1. Successful execution
        await repository.finalizeTask(taskRecord, taskDef.retryStrategy, undefined, { durationMs: 50 });

        let updatedTask = (await tasksCollection.findOne({ _id: taskId }))!;
        expect(updatedTask.status).toBe('completed');
        expect(updatedTask.lastSuccess).toBeDefined();
        expect(updatedTask.lastSuccess?.durationMs).toBe(50);
        expect(updatedTask.executionHistory).toHaveLength(1);
        expect(updatedTask.executionHistory![0].status).toBe('completed');
        expect(updatedTask.executionHistory![0].durationMs).toBe(50);

        // 2. Failed execution
        // Simulate re-locking (update status back to processing)
        await tasksCollection.updateOne({ _id: taskId }, { $set: { status: 'processing' } });
        updatedTask = (await tasksCollection.findOne({ _id: taskId }))!;

        const error = new Error('Test failure');
        await repository.finalizeTask(updatedTask, taskDef.retryStrategy, error, { durationMs: 20 });

        updatedTask = (await tasksCollection.findOne({ _id: taskId }))!;
        // Should preserve lastSuccess
        expect(updatedTask.lastSuccess).toBeDefined();
        expect(updatedTask.lastSuccess?.durationMs).toBe(50); // From previous success

        // Should append to history
        expect(updatedTask.executionHistory).toHaveLength(2);
        expect(updatedTask.executionHistory![1].status).toBe('failed');
        expect(updatedTask.executionHistory![1].error).toBe('Test failure');
        expect(updatedTask.executionHistory![1].durationMs).toBe(20);
    });

    it('should cap executionHistory at 5 items (default)', async () => {
        const doc = { _id: new ObjectId(), value: 1 };
        const taskDef = createTaskDef();
        const taskId = new ObjectId();

        await tasksCollection.insertOne({
            _id: taskId,
            task: taskDef.task,
            sourceDocId: doc._id,
            status: 'processing',
            attempts: 1,
            scheduledAt: new Date(),
            createdAt: new Date(),
            updatedAt: new Date(),
            lastObservedValues: null,
            lastError: null,
            lockExpiresAt: new Date(Date.now() + 5000),
        } as any);

        let taskRecord = (await tasksCollection.findOne({ _id: taskId }))!;

        // Add 10 executions
        for (let i = 0; i < 10; i++) {
            // finalizeTask only transitions a task that is still being processed
            // (CAS status guard), so simulate a real worker re-claiming the task
            // (status -> 'processing') before each finalize.
            await tasksCollection.updateOne({ _id: taskId }, { $set: { status: 'processing' } });
            taskRecord = (await tasksCollection.findOne({ _id: taskId }))!;

            await repository.finalizeTask(
                taskRecord,
                taskDef.retryStrategy,
                undefined,
                { durationMs: i },
                5, // explicitly pass default 5 as repository logic doesn't know about taskDef defaults here
            );
        }

        const updatedTask = (await tasksCollection.findOne({ _id: taskId }))!;
        expect(updatedTask.executionHistory).toHaveLength(5);
        // Last one should be i=9 (durationMs = 9)
        expect(updatedTask.executionHistory![4].durationMs).toBe(9);
        // First one should be i=5 (durationMs = 5) because 0-4 were sliced off
        expect(updatedTask.executionHistory![0].durationMs).toBe(5);
    });

    it('should respect custom executionHistoryLimit', async () => {
        const doc = { _id: new ObjectId(), value: 1 };
        const taskDef = createTaskDef({ executionHistoryLimit: 3 });
        const taskId = new ObjectId();

        await tasksCollection.insertOne({
            _id: taskId,
            task: taskDef.task,
            sourceDocId: doc._id,
            status: 'processing',
            attempts: 1,
            scheduledAt: new Date(),
            createdAt: new Date(),
            updatedAt: new Date(),
            lastObservedValues: null,
            lastError: null,
            lockExpiresAt: new Date(Date.now() + 5000),
        } as any);

        let taskRecord = (await tasksCollection.findOne({ _id: taskId }))!;

        // Add 10 executions
        for (let i = 0; i < 10; i++) {
            // Re-claim (status -> 'processing') before each finalize; see the
            // default-limit test above for why the CAS status guard requires it.
            await tasksCollection.updateOne({ _id: taskId }, { $set: { status: 'processing' } });
            taskRecord = (await tasksCollection.findOne({ _id: taskId }))!;

            await repository.finalizeTask(
                taskRecord,
                taskDef.retryStrategy,
                undefined,
                { durationMs: i },
                3, // pass custom limit explicitly
            );
        }

        const updatedTask = (await tasksCollection.findOne({ _id: taskId }))!;
        expect(updatedTask.executionHistory).toHaveLength(3);
        // Last one i=9
        expect(updatedTask.executionHistory![2].durationMs).toBe(9);
        // First one i=7
        expect(updatedTask.executionHistory![0].durationMs).toBe(7);
    });
});

describe('ReactiveTask durations', () => {
    const sandbox = createSandbox();
    const HOUR_MS = 60 * 60 * 1000;

    it.each([
        ['back', -HOUR_MS],
        ['forward', HOUR_MS],
    ])('are real when the clock is set %s during the run', async (_name, correctionMs) => {
        const instance = getNewInstance();
        const durations: unknown[] = [];
        try {
            await instance.initInstance({
                runCronTasks: false,
                monitoring: { enabled: true, scrapeMode: 'local' },
                onInfo: ({ code, duration }) => void (code === CODE_REACTIVE_TASK_FINISHED && durations.push(duration)),
            });
            await instance.mongodash.reactiveTask({
                task: 'report',
                collection: 'reports',
                debounce: 0,
                handler: async () => {
                    const { now } = Date;
                    sandbox.stub(Date, 'now').callsFake(() => now() + correctionMs);
                },
            });
            await instance.mongodash.startReactiveTasks();
            await instance.mongodash.getCollection('reports').insertOne({});

            const records = instance.mongodash.getCollection('reports_tasks');
            const record = await waitUntil(() => records.findOne({ status: 'completed' }), { timeoutMs: 2 * HOUR_MS });
            const metrics = await (await instance.mongodash.getPrometheusMetrics())!.getMetricsAsJSON();
            const sum = getMetric(metrics as any, 'reactive_tasks_duration_seconds').values.find((value: any) => value.metricName.endsWith('_sum'))!;
            durations.push(record.executionHistory[0].durationMs, record.lastSuccess.durationMs, sum.value * 1000);

            expect(durations).toHaveLength(4);
            expect(durations.filter((duration) => !(Number(duration) >= 0 && Number(duration) < 10_000))).toEqual([]);
        } finally {
            sandbox.restore();
            await instance.cleanUpInstance();
        }
    });
});
