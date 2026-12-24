import { Document, MongoNetworkError, ObjectId } from 'mongodb';
import * as sinon from 'sinon';
import { RetryPolicy } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';
import { assertMetricValue } from '../testHelpersReactive';

const TASK = 'crashing';

describe('Reactive tasks - runs that never finished', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let runs: number;
    let errors: Error[];
    let infos: { code: string; reason?: string; attempt?: number; taskId?: string }[];

    beforeEach(async () => {
        runs = 0;
        errors = [];
        infos = [];
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, onInfo: (info) => infos.push(info as any), monitoring: { enabled: true } });
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
    });
    afterEach(async () => {
        sinon.restore();
        await instance.cleanUpInstance();
    });

    const getTasks = () => mongodash.getCollection('crashing_tasks');
    const waitForStatus = (status: string) => waitUntil(() => getTasks().findOne({ status }), { intervalMs: 10, message: status });

    async function start(retryPolicy: Partial<RetryPolicy> | undefined, record: Document) {
        await mongodash.getCollection<{ _id: any }>('crashing').insertOne({ _id: 'doc' });
        await mongodash.reactiveTask({
            task: TASK,
            collection: 'crashing',
            debounce: 0,
            retryPolicy: retryPolicy && ({ type: 'fixed', interval: '1ms', ...retryPolicy } as RetryPolicy),
            handler: async () => {
                runs++;
            },
        });
        const past = new Date(Date.now() - 60000);
        await getTasks().insertOne({
            _id: new ObjectId(),
            task: TASK,
            sourceDocId: 'doc',
            status: 'processing',
            nextRunAt: past,
            startedAt: past,
            dueAt: past,
            createdAt: past,
            updatedAt: past,
            lastObservedValues: { _id: 'doc' },
            ...record,
        });
        await mongodash.startReactiveTasks();
    }

    it.each([
        ['the limit is used up', { maxAttempts: 2 }, 2],
        ['the limit is exceeded', { maxAttempts: 2 }, 50],
        ['the default limit is used up', undefined, 5],
    ])('fails the task like a handler error when %s', async (_, retryPolicy, attempts) => {
        await start(retryPolicy, { attempts });

        const record = await waitForStatus('failed');

        expect(runs).toBe(0);
        expect(record).toMatchObject({
            nextRunAt: null,
            lastError: expect.stringMatching(/^Abandoned: the last run of the reactive task '.+' for the document .+ did not finish/),
            firstErrorAt: expect.any(Date),
            lastFinalizedAt: expect.any(Date),
            executionHistory: [{ status: 'failed', durationMs: 0, error: record.lastError }],
        });
        expect(errors.map(({ message }) => message)).toEqual([record.lastError]);
        await waitUntil(() => infos.some(({ code }) => code === mongodash.CODE_REACTIVE_TASK_FAILED), { message: 'the failure is reported' });
        const codes = [mongodash.CODE_REACTIVE_TASK_STARTED, mongodash.CODE_REACTIVE_TASK_FAILED];
        expect(infos.filter(({ code }) => codes.includes(code as any))).toEqual([
            expect.objectContaining({
                code: mongodash.CODE_REACTIVE_TASK_FAILED,
                status: 'failed',
                reason: record.lastError,
                taskId: record._id.toString(),
            }),
        ]);
        const metrics = await (await mongodash.getPrometheusMetrics())!.getMetricsAsJSON();
        assertMetricValue(metrics as any, 'reactive_tasks_duration_seconds', { task_name: TASK, status: 'failed', le: '+Inf' }, 1);
    });

    it.each([
        ['an attempt is left', { maxAttempts: 2 }, { attempts: 1 }],
        ['the number of attempts is not limited', { maxAttempts: -1 }, { attempts: 50 }],
        ['only the duration is limited', { maxDuration: '1h' }, { attempts: 50, firstErrorAt: new Date(0) }],
        ['the task was waiting for a manual retry', { maxAttempts: 2 }, { attempts: 2, status: 'pending' }],
        ['the document changed during the lost run', { maxAttempts: 2 }, { attempts: 2, status: 'processing_dirty' }],
    ])('runs the task again when %s', async (_, retryPolicy, record) => {
        await start(retryPolicy, record);

        const { _id, attempts, executionHistory } = await waitForStatus('completed');

        expect(runs).toBe(1);
        expect(attempts).toBe(record.attempts + 1);
        expect(errors).toEqual([]);

        const lostRun = { status: 'failed', durationMs: 0, error: 'The run did not finish. Its process probably stopped.' };
        const isLost = !('status' in record && record.status === 'pending');
        expect(executionHistory).toMatchObject([...(isLost ? [lostRun] : []), { status: 'completed' }]);
        const event = { code: mongodash.CODE_REACTIVE_TASK_RUN_LOST, taskId: _id.toString(), attempt: attempts };
        expect(infos.filter(({ code }) => code === event.code)).toEqual(isLost ? [expect.objectContaining(event)] : []);
        const metrics = await (await mongodash.getPrometheusMetrics())!.getMetricsAsJSON();
        assertMetricValue(metrics as any, 'reactive_tasks_retries_total', { task_name: TASK }, 1);
    });

    it('keeps the newest entries of the history when a lost run is added', async () => {
        const executionHistory = Array.from({ length: 5 }, (_, i) => ({ at: new Date(i), status: 'failed', durationMs: i, error: '$old' }));
        await start({ maxAttempts: -1 }, { attempts: 5, executionHistory });

        const record = await waitForStatus('completed');

        expect(record.executionHistory.map(({ error }: Document) => error)).toEqual([
            '$old',
            '$old',
            '$old',
            expect.stringContaining('did not finish'),
            undefined,
        ]);
    });

    it('runs the task also when the lost run cannot be recorded', async () => {
        const updateOne = getTasks().updateOne.bind(getTasks());
        sinon.stub(getTasks(), 'updateOne').callsFake((async (...args: Parameters<typeof updateOne>) => {
            if (JSON.stringify(args[1]).includes('did not finish')) throw new Error('no primary');
            return updateOne(...args);
        }) as any);
        await start({ maxAttempts: 2 }, { attempts: 1 });

        await waitForStatus('completed');

        expect(runs).toBe(1);
        expect(errors.map(({ message }) => message)).toEqual(['no primary']);
    });

    it('runs a task with only one attempt when the reply to its claim is lost', async () => {
        const findOneAndUpdate = getTasks().findOneAndUpdate.bind(getTasks()) as any;
        let isLost = false;
        sinon.stub(getTasks(), 'findOneAndUpdate').callsFake((async (...args: any[]) => {
            const result = await findOneAndUpdate(...args);
            if (!result?.value || isLost) return result;
            isLost = true;
            throw new MongoNetworkError('the reply is lost');
        }) as any);
        await start({ maxAttempts: 1 }, { status: 'pending', attempts: 0 });

        const { attempts, executionHistory } = await waitForStatus('completed');

        expect(runs).toBe(1);
        expect(attempts).toBe(1);
        expect(executionHistory).toMatchObject([{ status: 'completed' }]);
        expect(errors.map(({ message }) => message)).toEqual(['the reply is lost']);
    });

    it('reports a lost lock when another worker takes the task before it is marked as failed', async () => {
        const findOneAndUpdate = getTasks().findOneAndUpdate.bind(getTasks()) as any;
        sinon.stub(getTasks(), 'findOneAndUpdate').callsFake((async (...args: any[]) => {
            if (JSON.stringify(args[1]).includes('Abandoned')) {
                await getTasks().updateOne({}, { $set: { startedAt: new Date(), nextRunAt: new Date(Date.now() + 60000) } });
            }
            return findOneAndUpdate(...args);
        }) as any);
        await start({ maxAttempts: 1 }, { attempts: 1 });

        const lockLost = await waitUntil(() => infos.find(({ code }) => code === mongodash.CODE_REACTIVE_TASK_LOCK_LOST));

        expect(lockLost).toMatchObject({ taskId: expect.any(String) });
        expect(await getTasks().findOne({})).toMatchObject({ status: 'processing' });
        const metrics = await (await mongodash.getPrometheusMetrics())!.getMetricsAsJSON();
        assertMetricValue(metrics as any, 'reactive_tasks_lock_lost_total', { task_name: TASK }, 1);
    });

    it.each([
        ['fails the task when no attempt is left', { attempts: 2 }, { status: 'failed', attempts: 3 }],
        ['gives the task back with the lost run in its history', { attempts: 1 }, { status: 'pending', attempts: 1 }],
    ])('%s, also when the claim ends after a stop', async (_, record, expected) => {
        const findOneAndUpdate = getTasks().findOneAndUpdate.bind(getTasks()) as any;
        sinon.stub(getTasks(), 'findOneAndUpdate').callsFake((async (...args: any[]) => {
            const result = await findOneAndUpdate(...args);
            if (result?.value) (mongodash._scheduler as any).worker.refuseNewTasks();
            return result;
        }) as any);
        await start({ maxAttempts: 2 }, record);

        const stored = await waitForStatus(expected.status);

        expect(stored).toMatchObject({
            ...expected,
            executionHistory: [{ status: 'failed', durationMs: 0, error: expect.stringContaining('did not finish') }],
        });
        expect(runs).toBe(0);
    });

    it('can be retried by hand after it was abandoned', async () => {
        await start({ maxAttempts: 2 }, { attempts: 2 });
        await waitForStatus('failed');

        expect(await mongodash.retryReactiveTasks({ task: TASK, errorMessage: 'Abandoned' })).toEqual({ modifiedCount: 1 });

        await waitForStatus('completed');
        expect(runs).toBe(1);
    });
});
