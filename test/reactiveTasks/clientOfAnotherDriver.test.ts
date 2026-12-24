import { MongoClient } from 'mongodb';
import { getNewInstance } from '../testHelpers';

const { getConnectionString } = require('../../tools/testingDatabase');

const BSON_VERSION = Symbol.for('@@mdb.bson.version');

/** Like a client of mongoose, which can bring its own copy of the driver. */
function createClientOfAnotherDriver(): MongoClient {
    const client = new MongoClient(getConnectionString());
    const startSession = client.startSession.bind(client);
    client.startSession = (...args) => {
        const session = startSession(...args);
        // The driver itself passes options here.
        if (args.length > 0) return session;
        const id = Object.create(session.id!.id, { [BSON_VERSION]: { value: 1 } });
        return Object.defineProperty(session, 'id', { value: { id } });
    };
    return client;
}

describe('A client from another major version of the driver', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ uri: undefined, mongoClient: createClientOfAnotherDriver(), onInfo: () => undefined } as any);
    });
    afterEach(() => instance.cleanUpInstance());

    it('is refused by reactiveTask(), which says how to repair it', async () => {
        const registration = instance.mongodash.reactiveTask({ task: 'task', collection: 'orders', handler: async () => undefined });

        await expect(registration).rejects.toThrow(/comes from another major version of the package 'mongodb' .* 'npm ls mongodb'/);
        expect(instance.mongodash._scheduler.getRegistry().getAllTasks()).toEqual([]);
    });

    it('still runs cron tasks', async () => {
        let runs = 0;
        await instance.mongodash.cronTask('task', '1h', async () => void runs++);
        await instance.mongodash.runCronTask('task');
        expect(runs).toBe(1);
    });

    it('gets only plain values from withLock(), because it refuses an ObjectId of this version', async () => {
        const lock = await instance.mongodash.withLock('key', () => instance.mongodash.getCollection('locks').findOne());
        expect(lock!.lockId).toMatch(/^[0-9a-f]{24}$/);
    });
});
