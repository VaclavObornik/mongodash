import { Collection, MongoClient } from 'mongodb';
import { createClaim } from '../src/createClaim';
import { lockExpirationFields } from '../src/lockExpiration';
const { getConnectionString } = require('../tools/testingDatabase');

describe('createClaim', () => {
    let client: MongoClient;
    let tasks: Collection<{ _id: string; n: number }>;

    beforeEach(async () => {
        client = await new MongoClient(getConnectionString()).connect();
        tasks = client.db().collection('claims');
        await tasks.deleteMany({});
        await tasks.insertOne({ _id: 'task', n: 1 });
    });
    afterEach(() => client.close());

    const claimTask = async (lockTimeMs = 60_000) => {
        const claim = createClaim('lockedTill', lockTimeMs, { n: '$n' });
        await tasks.findOneAndUpdate({ _id: 'task' }, [{ $set: { ...claim.lockFields, n: 2 } }], claim.options);
        return claim;
    };

    it('can find the claimed task and put the replaced values back', async () => {
        const { filter } = await claimTask();

        await tasks.updateOne(filter, [{ $set: { n: '$lockedTillByServer.claim.n' } }]);

        expect(await tasks.findOne()).toMatchObject({ n: 1 });
    });

    it.each([
        ['a renewal', () => tasks.updateOne({ _id: 'task' }, [{ $set: lockExpirationFields('lockedTill', 70_000) }])],
        ['another claim', () => claimTask()],
        ['the end of the lock', () => tasks.updateOne({ _id: 'task' }, { $set: { lockedTill: null } })],
    ])('does not find the task any more after %s', async (_name, change) => {
        const { filter } = await claimTask();
        expect(await tasks.countDocuments(filter)).toBe(1);

        await change();

        expect(await tasks.countDocuments(filter)).toBe(0);
    });

    it('does not go on waiting on the server for a record that a transaction holds', async () => {
        const session = client.startSession();
        session.startTransaction();
        await tasks.updateOne({ _id: 'task' }, { $set: { n: 5 } }, { session });

        await expect(claimTask(1000)).rejects.toThrow();

        const { inprog } = await client.db('admin').command({ currentOp: 1, ns: tasks.namespace, op: 'command' });
        expect(inprog).toEqual([]);
        await session.abortTransaction();
        await session.endSession();
    });

    it.each([
        [60_000, 24_000],
        [300_000, 30_000],
        [100, 1000],
        [NaN, 30_000],
    ])('waits for the reply of a lock of %d ms for %d ms, and the server ends it before', (lockTimeMs, socketTimeoutMS) => {
        expect(createClaim('lockedTill', lockTimeMs, {}).options).toEqual({ socketTimeoutMS, maxTimeMS: 0.8 * socketTimeoutMS });
    });
});
