import { Collection } from 'mongodb';
import { getNewInstance, Instance } from './testHelpers';

describe('withLock - a document in the collection that is not a lock', () => {
    let instance: Instance;
    let locks: Collection<any>;

    beforeAll(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false });
        locks = instance.mongodash.getCollection('locks') as Collection<any>;
    });

    afterAll(() => instance.cleanUpInstance());

    beforeEach(async () => {
        await locks.deleteMany({});
    });

    it.each([
        ['no expiresAt', { note: 'mine' }],
        ['only an id', {}],
        ['expiresAt null', { expiresAt: null }],
        ['another type of expiresAt', { expiresAt: 'soon' }],
    ])('is neither taken over nor deleted (%s)', async (_name, fields) => {
        const document = { _id: 'key', ...fields };
        await locks.insertOne(document);

        const outcome = await instance.mongodash.withLock('key', async () => 'entered', { maxWaitForLock: 0 }).catch((error) => error);

        expect(instance.mongodash.isLockAlreadyAcquiredError(outcome, 'key')).toBe(true);
        expect(await locks.find().toArray()).toEqual([document]);
    });
});
