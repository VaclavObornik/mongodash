import { ClientSession, MongoClient } from 'mongodb';
import { getNewInstance, Instance } from './testHelpers';
const { version: driverVersion } = require('mongodb/package.json');
const { getConnectionString } = require('../tools/testingDatabase');

let instance: Instance;
afterEach(() => instance.cleanUpInstance());

describe('withTransaction - a client that reads from secondaries', () => {
    it('can read inside the transaction', async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, clientOptions: { readPreference: 'secondaryPreferred' } });
        const { withTransaction, getCollection } = instance.mongodash;
        await getCollection('orders').insertOne({ n: 1 });

        const order = await withTransaction((session) => getCollection('orders').findOne({}, { session }));

        expect(order).toMatchObject({ n: 1 });
    });
});

describe('withTransaction - a session that ends early', () => {
    let observer: MongoClient;
    let hook: jest.Mock;

    beforeEach(async () => {
        hook = jest.fn();
        instance = getNewInstance();
        // With one connection, an abort always reaches the server after a commit that is already on its way.
        await instance.initInstance({ runCronTasks: false, clientOptions: { maxPoolSize: 1 } });
        observer = await new MongoClient(getConnectionString()).connect();
        await observer.db().createCollection('orders');
    });

    afterEach(() => observer.close());

    /** Stores an order, registers the hook, and ends with the given step. */
    const placeOrder = (lastStep: (session: ClientSession) => Promise<unknown>) =>
        instance.mongodash.withTransaction(async (session) => {
            await instance.mongodash.getCollection('orders').insertOne({}, { session });
            instance.mongodash.registerPostCommitHook(session, hook);
            await lastStep(session);
            return 'done';
        });

    const countOrders = () => observer.db().collection('orders').countDocuments();

    it('rejects when the client is closed before the commit', async () => {
        const result = placeOrder(() => instance.mongodash.getMongoClient().close());

        await expect(result).rejects.toThrow('The session ended before the transaction was committed, so its changes were not stored.');
        expect(await countOrders()).toBe(0);
        expect(hook).not.toHaveBeenCalled();
    });

    it.each<[string, (session: ClientSession) => Promise<unknown>]>([
        ['aborts on purpose', (session) => session.abortTransaction()],
        ['aborts on purpose and ends the session', (session) => session.abortTransaction().then(() => session.endSession())],
    ])('returns the result when the callback %s', async (_name, lastStep) => {
        expect(await placeOrder(lastStep)).toBe('done');
        expect(await countOrders()).toBe(0);
        expect(hook).not.toHaveBeenCalled();
    });

    // Older drivers end the process with an uncaught exception when an abort comes after the commit.
    const itWithLateAborts = parseInt(driverVersion) >= 6 ? it : it.skip;

    itWithLateAborts.each<[string, (session: ClientSession) => Promise<unknown>]>([
        ['the commit after the callback', async (session) => void setImmediate(() => session.endSession())],
        ['the commit of the callback', (session) => Promise.all([session.commitTransaction(), session.endSession()])],
    ])('runs the hook when the end of the session is too late to stop %s', async (_name, lastStep) => {
        expect(await placeOrder(lastStep)).toBe('done');
        expect(await countOrders()).toBe(1);
        expect(hook).toHaveBeenCalledTimes(1);
    });

    it('returns the result when the callback commits and ends the session itself', async () => {
        const result = await placeOrder(async (session) => {
            await session.commitTransaction();
            await session.endSession();
        });

        expect(result).toBe('done');
        expect(await countOrders()).toBe(1);
        expect(hook).toHaveBeenCalledTimes(1);
    });
});
