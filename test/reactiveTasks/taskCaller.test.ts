import { noop } from 'lodash';
import { Collection, Document } from 'mongodb';
import { CODE_REACTIVE_TASK_FAILED } from '../../src';
import { ReactiveTaskHandler } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { createGate, getNewInstance, Instance, waitUntil } from '../testHelpers';

type Task = () => Promise<unknown>;
type Caller = (task: Task) => unknown;

describe('Reactive tasks - the task caller', () => {
    let instance: Instance;
    let errors: string[];
    let failures: (string | undefined)[];
    let runs: number;

    beforeEach(() => {
        errors = [];
        failures = [];
        runs = 0;
        instance = getNewInstance();
        instance.setOnError(({ message }) => errors.push(message));
    });
    afterEach(() => instance.cleanUpInstance());

    /** Returns the record after the only allowed attempt. */
    async function runTask(caller: Caller, handler: ReactiveTaskHandler<Document>): Promise<Document> {
        const { mongodash } = instance;
        const onInfo = ({ code, reason }: { code?: string; reason?: string }) => code === CODE_REACTIVE_TASK_FAILED && failures.push(reason);
        await instance.initInstance({ runCronTasks: false, onInfo, taskCaller: caller as any });
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        await mongodash.reactiveTask({
            task: 'pay',
            collection: 'orders',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 1 },
            handler: async (context) => {
                runs++;
                await handler(context);
            },
        });
        await mongodash.startReactiveTasks();
        await mongodash.getCollection<{ _id: string }>('orders').insertOne({ _id: 'order' });
        const records: Collection = mongodash.getCollection('orders_tasks');
        const record = await waitUntil(() => records.findOne({ status: { $in: ['completed', 'failed'] } }), {
            intervalMs: 10,
            message: 'the run has an outcome',
        });
        await mongodash.stopReactiveTasks();
        return record;
    }

    const succeed = async () => undefined;
    const fail = () => Promise.reject(new Error('card declined'));
    const failTracing = () => Promise.reject(new Error('tracing failed'));

    it.each<[string, Caller, ReactiveTaskHandler<Document>, string, number]>([
        ['hides the error', (task) => task().catch(noop), fail, 'card declined', 1],
        ['does not return the promise', (task) => void task(), fail, 'card declined', 1],
        ['does not call the task', succeed, succeed, "The task caller ended without calling the task 'pay'. To leave tasks out, use a task filter.", 0],
        ['throws before the task', failTracing, succeed, 'tracing failed', 0],
        ['throws after a good run', (task) => task().then(failTracing), succeed, 'tracing failed', 1],
    ])('that %s fails the run with one report', async (_name, caller, handler, reason, expectedRuns) => {
        expect(await runTask(caller, handler)).toMatchObject({ status: 'failed', attempts: 1, lastError: reason });

        expect(runs).toBe(expectedRuns);
        expect(errors).toEqual([reason]);
        expect(failures).toEqual([reason]);
    });

    it('that wraps the error of the handler does not report it again', async () => {
        const wrapError: Caller = (task) => task().catch((cause) => Promise.reject(new Error(`task failed: ${cause.message}`)));

        expect(await runTask(wrapError, fail)).toMatchObject({ status: 'failed', lastError: 'task failed: card declined' });

        expect(errors).toEqual(['card declined']);
        expect(failures).toEqual(['card declined']);
    });

    it('that throws is reported also when the run has lost its lock', async () => {
        const loseLock: ReactiveTaskHandler<Document> = async ({ markCompleted }) => {
            const ofOtherWorker = { startedAt: new Date(0), status: 'completed', nextRunAt: null };
            await instance.mongodash.getCollection('orders_tasks').updateOne({}, { $set: ofOtherWorker });
            await markCompleted();
        };

        await runTask((task) => task().then(failTracing), loseLock);

        await waitUntil(() => errors.length > 0, { message: 'the error is reported' });
        expect(errors).toEqual(['tracing failed']);
    });

    it('can repeat a failed task, and the last call decides', async () => {
        const handler: ReactiveTaskHandler<Document> = async ({ deferCurrent, getDocument }) => {
            if (runs > 1) return;
            deferCurrent(60_000);
            await instance.mongodash.getCollection('orders').deleteMany({});
            await getDocument().catch(noop);
            await fail();
        };

        const expected = { status: 'completed', attempts: 1, lastObservedValues: { _id: 'order' } };
        expect(await runTask((task) => task().catch(task), handler)).toMatchObject(expected);

        expect(runs).toBe(2);
        expect(errors).toEqual(['card declined']);
    });

    it('that fails after a repeated task is reported as well', async () => {
        await runTask(
            (task) => task().catch(task).then(failTracing),
            () => (runs === 1 ? fail() : succeed()),
        );

        expect(errors).toEqual(['card declined', 'tracing failed']);
    });

    it('can give a run up while its handler still works', async () => {
        const stuck = createGate();
        const withTimeLimit: Caller = (task) => Promise.race([task(), stuck.reached.then(() => Promise.reject(new Error('time limit')))]);

        expect(await runTask(withTimeLimit, stuck.pass)).toMatchObject({ status: 'failed', attempts: 1, lastError: 'time limit' });

        expect(errors).toEqual(['time limit']);
    });

    it('cannot start the handler after it has ended', async () => {
        let callLate: Task;
        const record = await runTask(async (task) => {
            callLate = task;
        }, succeed);

        await callLate!();

        expect(record.status).toBe('failed');
        expect(runs).toBe(0);
        expect(errors).toContain("The task caller called the reactive task 'pay' after it had ended, so the handler did not start.");
    });
});
