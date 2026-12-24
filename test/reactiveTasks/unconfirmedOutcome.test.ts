import { Collection, Document } from 'mongodb';
import { stub } from 'sinon';
import { CODE_REACTIVE_TASK_LOCK_LOST, CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION } from '../../src';
import { ReactiveTaskHandler } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';
import { interceptWrites } from '../testHelpersReactive';

type Handler = ReactiveTaskHandler<Document>;

const CUT = 'connection closed';

describe('Reactive tasks - an outcome that the database does not confirm', () => {
    let instance: Instance;
    let records: Collection<any>;
    let errors: string[];
    let infoCodes: (string | undefined)[];
    let runs: number;
    let writes: number;

    beforeEach(() => {
        errors = [];
        infoCodes = [];
        runs = 0;
        writes = 0;
        instance = getNewInstance();
        instance.setOnError(({ message }) => errors.push(message));
    });
    afterEach(() => instance.cleanUpInstance());

    async function start(handler: Handler, { visibilityTimeoutMs = 60_000, maxAttempts = 1 } = {}) {
        const { mongodash } = instance;
        const onInfo = ({ code }: { code?: string }) => infoCodes.push(code);
        await instance.initInstance({ runCronTasks: false, visibilityTimeoutMs, monitoring: { enabled: true, scrapeMode: 'local' }, onInfo });
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        records = mongodash.getCollection('orders_tasks');
        await mongodash.reactiveTask({
            task: 'pay',
            collection: 'orders',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts },
            handler: async (context) => {
                runs++;
                await handler(context);
            },
        });
        await mongodash.startReactiveTasks();
    }

    /** With isDone, the server does the write, and only its reply gets lost. */
    function failWritesWhile(shouldFail: () => boolean, isDone = false): void {
        interceptWrites(records, async (write) => {
            writes += 1;
            if (!shouldFail()) return write();
            if (isDone) await write();
            throw new Error(CUT);
        });
    }

    const insertOrder = () => instance.mongodash.getCollection<{ _id: string }>('orders').insertOne({ _id: 'order' });
    const waitForEnd = () => waitUntil(() => records.findOne({ status: { $in: ['completed', 'failed'] } }), { intervalMs: 10 });

    async function getSampleCounts(): Promise<Record<string, number>> {
        const metrics = await (await instance.mongodash.getPrometheusMetrics())!.getMetricsAsJSON();
        const { values } = metrics.find(({ name }) => name === 'reactive_tasks_duration_seconds')! as any;
        const counts = values.filter(({ metricName }: Document) => metricName === 'reactive_tasks_duration_seconds_count');
        return Object.fromEntries(counts.map(({ labels, value }: Document) => [labels.status, value]));
    }

    describe.each([
        ['when the write never reached the server', false],
        ['when only the reply got lost', true],
    ])('%s', (_name, isDone) => {
        it.each<[string, Handler, Document, string]>([
            ['a success', async () => undefined, { status: 'completed' }, 'success'],
            ['markCompleted()', ({ markCompleted }) => markCompleted(), { status: 'completed' }, 'success'],
            ['a failure', () => Promise.reject(new Error('card declined')), { status: 'failed', lastError: 'card declined' }, 'failed'],
            ['a deferral', async ({ deferCurrent }) => (runs === 1 ? deferCurrent(1000) : undefined), { status: 'completed' }, 'success'],
        ])('stores %s once', async (name, handler, expected, sample) => {
            await start(handler);
            failWritesWhile(() => writes === 1, isDone);
            await insertOrder();

            const record = await waitForEnd();
            await waitUntil(() => instance.mongodash._scheduler.concurrentRunnerInstance!.activeWorkers === 0, { message: 'the run ended' });

            expect(record).toMatchObject({ ...expected, attempts: 1 });
            expect(runs).toBe(name === 'a deferral' ? 2 : 1);
            expect(errors.filter((message) => message === CUT)).toHaveLength(1);
            expect(await getSampleCounts()).toEqual({ [sample]: 1 });
            expect(infoCodes).not.toContain(CODE_REACTIVE_TASK_LOCK_LOST);
        });
    });

    it('is a failed run when the server refuses the write of markCompleted()', async () => {
        await start(({ markCompleted }) => markCompleted(), { maxAttempts: 2 });
        const refusal = Object.assign(new Error('not authorized'), { code: 13 });
        stub(records, 'updateOne').callThrough().onFirstCall().rejects(refusal);
        await insertOrder();

        const executionHistory = [{ status: 'failed', error: 'not authorized' }, { status: 'completed' }];
        expect(await waitForEnd()).toMatchObject({ status: 'completed', attempts: 2, executionHistory });

        expect(infoCodes).not.toContain(CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION);
    });

    it('is stored at the end of the run when the handler catches the error of markCompleted()', async () => {
        await start(({ markCompleted }) => markCompleted().catch(() => undefined));
        const notAllowed = Object.assign(new Error('not allowed to write'), { code: 13 });
        const writes = stub(records, 'updateOne').callThrough().onFirstCall().rejects(notAllowed);
        await insertOrder();

        await waitUntil(() => writes.callCount === 2, { message: 'the second write of the run' });

        expect(await waitForEnd()).toMatchObject({ status: 'completed', attempts: 1 });
        expect(runs).toBe(1);
    });

    it.each<[string, Handler]>([
        ['a success', async () => undefined],
        ['a failure', () => Promise.reject(new Error('card declined'))],
        ['a deferral', async ({ deferCurrent }) => deferCurrent(60_000)],
    ])('gives both attempts of the driver to store %s less time than the lock has left', async (_name, handler) => {
        const visibilityTimeoutMs = 10_000;
        await start(handler, { visibilityTimeoutMs });
        const limits: number[] = [];
        for (const method of ['updateOne', 'findOneAndUpdate'] as const) {
            const original = records[method].bind(records) as (...args: any[]) => Promise<any>;
            stub(records, method).callsFake((...args: any[]) => {
                limits.push(args[2].socketTimeoutMS);
                return original(...args);
            });
        }
        await insertOrder();

        await waitUntil(() => records.findOne({ status: { $ne: 'processing' }, startedAt: { $exists: true } }), { intervalMs: 10 });

        // The lock is renewed after a fifth of its time, so it has at least four fifths left.
        expect(2 * Math.max(...limits)).toBeLessThan(0.81 * visibilityTimeoutMs);
    });

    it('repeats the write that ends an abandoned task', async () => {
        await start(async () => undefined);
        failWritesWhile(() => writes === 1);
        const past = new Date(0);

        await records.insertOne({ task: 'pay', sourceDocId: 'order', status: 'processing', attempts: 1, nextRunAt: past, dueAt: past, startedAt: past });

        expect(await waitForEnd()).toMatchObject({ status: 'failed', attempts: 2 });
        expect(errors).toEqual([expect.stringContaining('Abandoned'), CUT]);
    });

    it('is reported with the name of the task when the lock is over, and the task runs again', async () => {
        const isReported = () => errors.some((message) => message.includes('could not be stored'));
        await start(async () => undefined, { visibilityTimeoutMs: 1000, maxAttempts: 10 });
        failWritesWhile(() => !isReported());
        await insertOrder();

        expect(await waitForEnd()).toMatchObject({ status: 'completed', lastError: null });

        expect(errors).toContain(`The outcome of the reactive task 'pay' for the document 'order' could not be stored, so the run counts as lost: ${CUT}`);
        expect(runs).toBeGreaterThan(1);
    });

    it.each([
        ['is stored by a stop that comes during a short fault', 2, 'completed'],
        ['does not hold a stop until the lock is over', Infinity, 'processing'],
    ])('%s', async (_name, faults, status) => {
        await start(async () => undefined);
        failWritesWhile(() => writes <= faults);
        await insertOrder();
        await waitUntil(() => writes === 1, { intervalMs: 5 });

        await instance.mongodash.stopReactiveTasks();

        expect(await records.findOne()).toMatchObject({ status, attempts: 1 });
    });
});
