import { noop } from 'lodash';
import { ClientSession } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('reactiveTasks - completion inside a transaction', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ visibilityTimeoutMs: 1000 });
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
    ) => {
        let runs = 0;
        await instance.mongodash.reactiveTask({
            task: 'invoice',
            collection: 'orders',
            filter: { ignored: { $exists: false } },
            retryPolicy: { type: 'fixed', interval: '10ms' },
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
});
