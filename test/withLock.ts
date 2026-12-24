import * as assert from 'assert';
import _debug from 'debug';
import { isEqual, times } from 'lodash';
import { Document } from 'mongodb';
import { createSandbox } from 'sinon';
import { getNewInstance, wait, waitUntil } from './testHelpers';
import { getLaterClock } from './testHelpersClock';

const debug = _debug('mongodash:withLockTests');

describe('withLock', () => {
    let instance: ReturnType<typeof getNewInstance>;
    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance();
    });
    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    const sandbox = createSandbox();
    afterEach(() => sandbox.verifyAndRestore());

    it('should process concurrent tasks one by one', async () => {
        const { withLock } = instance.mongodash;
        const expectedReturnValue = 1000;

        const key = '1';
        const callTimes: Array<{ startedAt: Date; finishedAt: Date }> = [];
        const jobTime = 500;
        const maxWaitForLock = 3000;

        const stubs = times(10, () =>
            sandbox.spy(async () => {
                const startedAt = new Date();
                debug('Called method');
                await wait(jobTime);
                callTimes.push({ startedAt, finishedAt: new Date() });
                return expectedReturnValue;
            }),
        );

        const jobs = stubs.map((stub) =>
            withLock(key, stub, { maxWaitForLock, startingDelay: 50, expireIn: 15 * 1000 }).then(
                (result: number) => debug(`Result ${result}`),
                (err: Error) => debug(`Thrown ${err}`), // Need to suppress error, NodeJS 10 cannot Promise.allSettled()
            ),
        );

        await Promise.all(jobs);

        const successfulJobs = stubs.filter((stub) => stub.called);
        const maxSuccessfulJobs = maxWaitForLock / jobTime;
        assert(successfulJobs.length >= 2, 'No waiting job got the lock after its release');
        assert(
            successfulJobs.length <= maxSuccessfulJobs,
            `Count of successfulJobs (${successfulJobs.length}) is greater than maxSuccessfulJobs (${maxSuccessfulJobs})`,
        );

        assert(
            callTimes.every((time, i) => {
                const previousCall = callTimes[i - 1];
                return !previousCall || time.startedAt >= previousCall.finishedAt;
            }),
            `The job call times should not overlap:\n ${JSON.stringify(callTimes, null, 2)}`,
        );
    }, 7000);

    it.each([100, 500, 1000])('should throw if the lock cannot be acquired in a %i ms', async (time) => {
        const { withLock, getCollection, isLockAlreadyAcquiredError, LockAlreadyAcquiredError } = instance.mongodash;
        const key = `key-${time}`;

        let lockAcquiredResolver: () => void;
        const lockAcquiredPromise = new Promise<void>((resolve) => {
            lockAcquiredResolver = resolve;
        });
        let releaseLock: () => void;
        const lockHeldPromise = new Promise<void>((resolve) => {
            releaseLock = resolve;
        });

        const promise = withLock(key, async () => {
            lockAcquiredResolver();
            await lockHeldPromise;
        });

        // wait for the lock to be acquired
        await Promise.race([lockAcquiredPromise, promise]);

        try {
            const collection = getCollection('locks');
            const findOneAndUpdate = collection.findOneAndUpdate.bind(collection);
            let slowestAttempt = 0;
            sandbox.stub(collection, 'findOneAndUpdate').callsFake(async (...args: Parameters<typeof findOneAndUpdate>) => {
                const attemptStart = Date.now();
                try {
                    return await findOneAndUpdate(...args);
                } finally {
                    slowestAttempt = Math.max(slowestAttempt, Date.now() - attemptStart);
                }
            });

            const startingDelay = 50;
            const start = new Date();
            let caughtError: any;
            await assert.rejects(async () => {
                try {
                    await withLock(
                        key,
                        async () => {
                            /* noop */
                        },
                        { maxWaitForLock: time, startingDelay },
                    );
                } catch (err) {
                    caughtError = err;
                    throw err;
                }
            }, /The lock is already acquired./);

            const end = new Date();
            const realWait = end.getTime() - start.getTime();
            debug(`start at ${start.toISOString()}, end at ${end.toISOString()}, difference ${realWait}`);
            const tolerance = 100;

            // withLock gives up early when another attempt, expected to last as long as the previous one, would not fit into maxWaitForLock
            assert(realWait >= time - startingDelay - slowestAttempt - tolerance, `The wait time was not long enough (${realWait}).`);

            assert.strictEqual(caughtError instanceof LockAlreadyAcquiredError, true);
            assert.strictEqual((caughtError as Error).name, 'LockAlreadyAcquiredError');
            assert.strictEqual(isLockAlreadyAcquiredError(caughtError), true);
            assert.strictEqual(isLockAlreadyAcquiredError(caughtError, key), true);
            assert.strictEqual(isLockAlreadyAcquiredError(caughtError, 'anotherKey'), false);
        } finally {
            releaseLock!();
            await promise;
        }
    });

    it('should acquire lock immediately', async () => {
        const { withLock } = instance.mongodash;
        const key = 2;
        const startingDelay = 2000;
        const start = new Date();
        await withLock(
            key,
            async () => {
                const timeDiff = Date.now() - start.getTime();
                assert(timeDiff < startingDelay, `The lock was not acquired by the first attempt: ${timeDiff}`);
            },
            { maxWaitForLock: 5000, startingDelay },
        );
    });

    it('should propagate error and release the lock on failure', async () => {
        const { withLock, LockAlreadyAcquiredError, isLockAlreadyAcquiredError } = instance.mongodash;
        const key = 3;
        let caughtError: any;
        await assert.rejects(async () => {
            try {
                await withLock(key, async () => {
                    throw new Error('Some error!!!');
                });
            } catch (err) {
                caughtError = err;
                throw err;
            }
        }, /Some error!!!/);

        const startingDelay = 2000;
        const start = new Date();
        await withLock(
            key,
            async () => {
                const timeDiff = Date.now() - start.getTime();
                assert(timeDiff < startingDelay, `The lock was not acquired by the first attempt: ${timeDiff}`);
            },
            { maxWaitForLock: 5000, startingDelay },
        );

        assert.strictEqual(caughtError instanceof LockAlreadyAcquiredError, false);
        assert.strictEqual(isLockAlreadyAcquiredError(caughtError), false);
        assert.strictEqual(isLockAlreadyAcquiredError(caughtError, key), false);
        assert.strictEqual(isLockAlreadyAcquiredError(caughtError, 'anotherKey'), false);
    });

    it('should create expiration index on right field and use it in lock', async () => {
        const { withLock, getCollection } = instance.mongodash;
        const key = 5;
        const defaultExpiration = 15 * 1000;
        const collection = getCollection<Document & { _id: string }>('locks');
        const expirationKey = 'expiresAt';

        const start = Date.now();
        await withLock(key, async () => {
            const doc = await collection.findOne({ _id: `${key}` });
            assert(doc![expirationKey].getTime() <= (await getLaterClock(instance.mongodash)) + defaultExpiration, 'expiration is too long');
            assert(doc![expirationKey] >= new Date(start + defaultExpiration), 'expiration is too short');

            const expectedIndex = { name: 'expiresAtIndex', key: { [expirationKey]: 1 }, expireAfterSeconds: 0 };
            const indexes = await collection.listIndexes().toArray();
            assert(
                indexes.some(
                    ({ key, name, expireAfterSeconds }: { key: string; name: string; expireAfterSeconds?: number }) =>
                        isEqual(expectedIndex.key, key) && name === expectedIndex.name && expireAfterSeconds === expectedIndex.expireAfterSeconds,
                ),
                'The index should be created',
            );
        });
    });

    it('should not memoize a failed index setup - the next withLock retries createIndexes', async () => {
        const { withLock, getCollection } = instance.mongodash;
        const collection = getCollection('locks');

        const indexError = new Error('transient createIndexes failure');
        const createIndexesStub = sandbox.stub(collection, 'createIndexes').callThrough();
        createIndexesStub.onFirstCall().rejects(indexError);

        // The first call surfaces the setup failure...
        await assert.rejects(() => withLock('index-retry-key', async () => 'nope'), /transient createIndexes failure/);

        // ...but must not poison the memo: the next call retries createIndexes
        // and locking works for the rest of the process lifetime.
        const callback = sandbox.spy(async () => 'done');
        const result = await withLock('index-retry-key', callback);

        assert.strictEqual(result, 'done');
        assert.strictEqual(callback.callCount, 1);
        assert.strictEqual(createIndexesStub.callCount, 2, 'createIndexes must be retried by the next withLock call');
    });

    it('should prolong the lock if the task lasts too long', async () => {
        const { withLock, getCollection } = instance.mongodash;
        const key = 'prolong-test';
        const expireIn = 300;
        const collection = getCollection<Document & { _id: string; expiresAt: Date }>('locks');

        await withLock(
            key,
            async () => {
                const getExpiration = async () => (await collection.findOne({ _id: key }))!.expiresAt.getTime();
                const startExpiration = await getExpiration();

                await waitUntil(async () => (await getExpiration()) > startExpiration, { message: 'Lock was not prolonged' });
            },
            { expireIn },
        );
    });
});
