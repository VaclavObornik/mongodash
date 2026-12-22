import { Collection } from 'mongodb';
import * as sinon from 'sinon';
import { getNewInstance } from './testHelpers';

describe('withLock - failure to release the lock', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let withLock: typeof instance.mongodash.withLock;
    let locks: Collection;
    let errors: Error[];
    const releaseError = new Error('release failed');

    beforeEach(async () => {
        errors = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false });
        withLock = instance.mongodash.withLock;
        locks = instance.mongodash.getCollection('locks');
        sinon.stub(locks, 'deleteOne').onFirstCall().rejects(releaseError).callThrough();
    });
    afterEach(async () => {
        sinon.restore();
        await instance.cleanUpInstance();
    });

    it('returns the result of the callback and reports the failure', async () => {
        await expect(withLock('key', async () => 'result')).resolves.toBe('result');

        expect(errors).toEqual([releaseError]);
    });

    it('throws the error of the callback and reports the failure', async () => {
        const callbackError = new Error('callback failed');

        await expect(withLock('key', () => Promise.reject(callbackError))).rejects.toBe(callbackError);

        expect(errors).toEqual([releaseError]);
    });

    it('leaves a lock that expires', async () => {
        const { isLockAlreadyAcquiredError } = instance.mongodash;
        await withLock('key', async () => {});

        const refused = await withLock('key', async () => {}, { maxWaitForLock: 0 }).catch((error) => error);
        expect(isLockAlreadyAcquiredError(refused, 'key')).toBe(true);

        await locks.updateOne({}, { $set: { expiresAt: new Date(Date.now() - 60000) } });
        await expect(withLock('key', async () => 'next')).resolves.toBe('next');
        expect(await locks.countDocuments()).toBe(0);
    });

    it('rejects when the callback rejects with undefined', async () => {
        (locks.deleteOne as sinon.SinonStub).restore();

        const outcome = await withLock('key', () => Promise.reject(undefined)).then(
            () => 'resolved',
            (error) => ['rejected', error],
        );

        expect(outcome).toEqual(['rejected', undefined]);
        expect(errors).toEqual([]);
    });
});
