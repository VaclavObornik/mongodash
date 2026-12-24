import { noop } from 'lodash';
import { ClientSession, Document } from 'mongodb';
import { CODE_REACTIVE_TASK_DEFER_IGNORED, CODE_REACTIVE_TASK_RUN_LOST } from '../../src';
import { ReactiveTaskHandler } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('reactiveTasks - completion inside a transaction', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let errors: string[];
    let infoCodes: (string | undefined)[];
    let taskCaller: (task: () => Promise<void>) => Promise<void>;

    beforeEach(async () => {
        errors = [];
        infoCodes = [];
        taskCaller = (task) => task();
        instance = getNewInstance();
        instance.setOnError(({ message }) => errors.push(message));
        await instance.initInstance({
            visibilityTimeoutMs: 1000,
            onInfo: ({ code }) => infoCodes.push(code),
            taskCaller: ((task: () => Promise<void>) => taskCaller(task)) as any,
        });
        require('../../src/testing').configureForTesting();
        // A transaction cannot always create collections.
        await instance.mongodash.getCollection<any>('orders').insertOne({ _id: 'seed', ignored: true });
        await instance.mongodash.getCollection<any>('invoices').insertOne({ _id: 'seed' });
    }, 10000);

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    const invoices = () => instance.mongodash.getCollection<any>('invoices').find({ orderId: 'order' }).toArray();
    const record = () => instance.mongodash.getCollection<any>('orders_tasks').findOne({ sourceDocId: 'order' });

    const startTask = async (
        inTransaction: (session: ClientSession, complete: () => Promise<void>) => Promise<void>,
        beforeTransaction: () => Promise<unknown> = async () => {},
        interval = '10ms',
    ) => {
        let runs = 0;
        await instance.mongodash.reactiveTask({
            task: 'invoice',
            collection: 'orders',
            filter: { ignored: { $exists: false } },
            retryPolicy: { type: 'fixed', interval },
            handler: async ({ docId, markCompleted }) => {
                runs += 1;
                await instance.mongodash.withTransaction(async (session) => {
                    await beforeTransaction();
                    await instance.mongodash.getCollection<any>('invoices').insertOne({ orderId: docId, run: runs }, { session });
                    await inTransaction(session, () => markCompleted({ session }));
                });
            },
        });
        await instance.mongodash.startReactiveTasks();
        await instance.mongodash.getCollection<any>('orders').insertOne({ _id: 'order' });
        return () => runs;
    };

    it('completes the task when the driver repeats the transaction', async () => {
        const { MongoError } = require('mongodb');
        let attempts = 0;
        const getRuns = await startTask(async (_session, complete) => {
            attempts += 1;
            await complete();
            if (attempts === 1) {
                const error = new MongoError('write conflict');
                error.addErrorLabel('TransientTransactionError');
                throw error;
            }
        });

        await waitUntil(async () => (await record())?.status === 'completed', { message: 'the task is completed' });

        expect(attempts).toBe(2);
        expect(getRuns()).toBe(1);
        expect(await invoices()).toHaveLength(1);
    });

    it('does not commit a repeated transaction when another worker has taken the task meanwhile', async () => {
        instance.setOnError(noop);
        const { MongoError } = require('mongodb');
        let attempts = 0;
        await startTask(
            async (_session, complete) => {
                attempts += 1;
                await complete();
                if (attempts === 1) {
                    const error = new MongoError('write conflict');
                    error.addErrorLabel('TransientTransactionError');
                    throw error;
                }
            },
            async () => {
                if (attempts === 1) {
                    await instance.mongodash.getCollection<any>('orders_tasks').updateOne({ sourceDocId: 'order' }, { $set: { startedAt: new Date(0) } });
                }
            },
        );

        await waitUntil(async () => (await record())?.status === 'completed', { message: 'the next run completed the task' });

        expect(await invoices()).toHaveLength(1);
    });

    it('does not commit a repeated transaction when another worker has taken and completed the task meanwhile', async () => {
        instance.setOnError(noop);
        const { MongoError } = require('mongodb');
        let attempts = 0;
        await startTask(
            async (_session, complete) => {
                attempts += 1;
                await complete();
                if (attempts === 1) {
                    const error = new MongoError('write conflict');
                    error.addErrorLabel('TransientTransactionError');
                    throw error;
                }
            },
            async () => {
                if (attempts === 1) {
                    await instance.mongodash.getCollection<any>('invoices').insertOne({ orderId: 'order', run: 'of the other worker' });
                    await instance.mongodash
                        .getCollection<any>('orders_tasks')
                        .updateOne({ sourceDocId: 'order' }, { $set: { startedAt: new Date(0), status: 'completed', nextRunAt: null } });
                }
            },
        );

        await waitUntil(() => attempts === 2 && instance.mongodash._scheduler.concurrentRunnerInstance!.activeWorkers === 0, { message: 'the run ended' });

        expect(await invoices()).toEqual([expect.objectContaining({ run: 'of the other worker' })]);
    });

    it('allows more calls in one transaction', async () => {
        const getRuns = await startTask(async (_session, complete) => {
            await complete();
            await complete();
        });

        await waitUntil(async () => (await record())?.status === 'completed', { message: 'the task is completed' });

        expect(getRuns()).toBe(1);
        expect(await invoices()).toHaveLength(1);
    });

    it('does not commit the transaction of a run that lost its lock', async () => {
        instance.setOnError(noop);
        let isStolen = false;
        await startTask(async (_session, complete) => {
            if (!isStolen) {
                isStolen = true;
                await instance.mongodash.getCollection<any>('orders_tasks').updateOne({ sourceDocId: 'order' }, { $set: { startedAt: new Date(0) } });
            }
            await complete();
        });

        await waitUntil(async () => (await record())?.status === 'completed', { message: 'the next run completed the task' });

        expect(await invoices()).toHaveLength(1);
    });

    it('does not commit the transaction of a run that its caller has given up', async () => {
        let giveUp!: (error: Error) => void;
        taskCaller = (task) => Promise.race([task(), new Promise<never>((_, reject) => (giveUp = reject))]);
        const isFailureStored = async () => (await record()).lastError === 'time limit';
        const completeTooLate = async (_session: ClientSession, complete: () => Promise<void>) => {
            if (!(await isFailureStored())) {
                giveUp(new Error('time limit'));
                await waitUntil(isFailureStored);
            }
            await complete();
        };
        await startTask(completeTooLate, undefined, '500ms');

        await waitUntil(async () => (await record())?.status === 'completed', { message: 'the next run completed the task' });

        expect(await invoices()).toEqual([expect.objectContaining({ run: 2 })]);
        expect(errors).toContainEqual(expect.stringContaining('the run was already over when markCompleted() was called'));
    });

    describe('that is rolled back', () => {
        type Context = Parameters<ReactiveTaskHandler<Document>>[0];
        let runs: number;

        async function start(handler: (context: Context) => Promise<unknown>, maxAttempts = 1) {
            runs = 0;
            await instance.mongodash.reactiveTask({
                task: 'invoice',
                collection: 'orders',
                filter: { status: 'paid' },
                retryPolicy: { type: 'fixed', interval: '10ms', maxAttempts },
                handler: async (context) => {
                    runs++;
                    await handler(context);
                },
            });
            await instance.mongodash.startReactiveTasks();
            await instance.mongodash.getCollection<any>('orders').insertOne({ _id: 'order', status: 'paid' });
        }

        const invoice = ({ markCompleted }: Context, afterCompletion: () => unknown = () => undefined) =>
            instance.mongodash.withTransaction(async (session) => {
                await instance.mongodash.getCollection<any>('invoices').insertOne({ orderId: 'order' }, { session });
                await markCompleted({ session });
                await afterCompletion();
            });
        const rollBack = () => {
            throw new Error('rate limited');
        };
        const waitForCompletion = () => waitUntil(async () => (await record())?.status === 'completed', { message: 'the task is completed' });

        it('ends as a skip when the document does not match any more in the repeated transaction', async () => {
            const { MongoError } = require('mongodb');
            await start(({ getDocument, markCompleted }) =>
                instance.mongodash.withTransaction(async (session) => {
                    await getDocument({ session });
                    await markCompleted({ session });
                    await instance.mongodash.getCollection<any>('orders').updateOne({ _id: 'order' }, { $set: { status: 'refunded' } });
                    const error = new MongoError('write conflict');
                    error.addErrorLabel('TransientTransactionError');
                    throw error;
                }),
            );

            await waitForCompletion();

            expect(await record()).toMatchObject({ attempts: 1 });
            expect(infoCodes).not.toContain(CODE_REACTIVE_TASK_RUN_LOST);
        });

        it('leaves the task to deferCurrent()', async () => {
            await start((context) => invoice(context, rollBack).catch(() => context.deferCurrent(60_000)));

            await waitUntil(async () => runs === 1 && (await record()).status === 'pending', { message: 'the task is deferred' });

            expect(await record()).toMatchObject({ attempts: 0, nextRunAt: expect.any(Date) });
            expect(infoCodes).not.toContain(CODE_REACTIVE_TASK_DEFER_IGNORED);
        });

        it('leaves the task to a later markCompleted() without a session', async () => {
            await start(async (context) => {
                await invoice(context, rollBack).catch(() => undefined);
                await context.markCompleted();
            });

            await waitForCompletion();

            expect(await record()).toMatchObject({ attempts: 1 });
        });

        it('is a failed run when the handler ends without an error', async () => {
            await start((context) => invoice(context, runs === 1 ? rollBack : undefined).catch(() => undefined), 2);

            await waitForCompletion();

            expect(await record()).toMatchObject({ attempts: 2, executionHistory: [{ status: 'failed' }, { status: 'completed' }] });
            expect(await invoices()).toHaveLength(1);
            expect(errors).toEqual([expect.stringContaining('markCompleted() was called in a transaction that was rolled back')]);
        });
    });
});
