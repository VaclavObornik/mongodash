import { Collection, ObjectId } from 'mongodb';
import { createSandbox } from 'sinon';
import { getNewInstance, Instance, waitUntil } from './testHelpers';

jest.setTimeout(20_000);

const KEY = 'key';
const SHORT_MS = 500;
const LONG_MS = 60_000;

interface LockDocument {
    _id: string;
    lockId: string | ObjectId;
    expiresAt: Date;
}

describe('withLock - a holder that lost its lock', () => {
    const sandbox = createSandbox();
    let instance: Instance;
    let locks: Collection<LockDocument>;
    let finishHolders: () => void;
    let endOfTest: Promise<void>;
    let holders: Promise<unknown>[];
    let errors: string[];

    beforeEach(async () => {
        holders = [];
        errors = [];
        endOfTest = new Promise((resolve) => (finishHolders = resolve));
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false });
        locks = instance.mongodash.getCollection('locks');
    });

    afterEach(async () => {
        finishHolders();
        await Promise.all(holders);
        sandbox.restore();
        await instance.cleanUpInstance();
    });

    const readLock = async () => (await locks.findOne({ _id: KEY }))!;
    async function expireLock(): Promise<void> {
        await locks.dropIndex('expiresAtIndex'); // the TTL index would delete the expired lock at a random moment
        await locks.updateOne({ _id: KEY }, { $set: { expiresAt: new Date('2000-01-01') } });
    }

    /** Resolves once the lock is held; it stays held until the returned function or the end of the test. */
    async function hold(expireIn: number): Promise<() => Promise<void>> {
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        let holding!: Promise<unknown>;
        await new Promise<void>((resolve, reject) => {
            holding = instance.mongodash.withLock(
                KEY,
                async () => {
                    resolve();
                    await Promise.race([released, endOfTest]);
                },
                { expireIn, maxWaitForLock: 0 },
            );
            holding.catch(reject);
        });
        holders.push(holding);
        return async () => {
            release();
            await holding;
        };
    }

    /** Delays the renewals, so that none can come between the expiration and the takeover. */
    function holdRenewals() {
        let open!: () => void;
        const opened = new Promise<void>((resolve) => (open = resolve));
        const results: Promise<unknown>[] = [];
        const updateOne = locks.updateOne.bind(locks);
        sandbox.stub(locks, 'updateOne').callsFake((...args: Parameters<typeof updateOne>) => {
            if (!Array.isArray(args[1])) return updateOne(...args);
            const result = opened.then(() => updateOne(...args));
            results.push(result);
            return result;
        });
        return { open, results };
    }

    async function takeOverByOldVersion(): Promise<void> {
        await locks.replaceOne({ _id: KEY }, { lockId: new ObjectId(), expiresAt: new Date(Date.now() + LONG_MS) });
    }

    it.each([
        ['this version', () => hold(LONG_MS)],
        ['an older version', takeOverByOldVersion],
    ])('does not shorten the lock of a new holder with %s', async (_version, takeOver) => {
        const renewals = holdRenewals();
        const releaseFirst = await hold(SHORT_MS);
        await expireLock();
        await takeOver();
        const lockOfNewHolder = await readLock();

        renewals.open();
        await waitUntil(() => renewals.results.length > 0, { intervalMs: 10, message: 'the first holder tries to renew' });
        await Promise.all(renewals.results);
        expect(await readLock()).toEqual(lockOfNewHolder);

        await releaseFirst();
        expect(await readLock()).toEqual(lockOfNewHolder);
    });

    it('is still renewed when nobody took the expired lock', async () => {
        const release = await hold(SHORT_MS);
        await expireLock();

        await waitUntil(async () => (await readLock()).expiresAt > new Date(), { intervalMs: 10, message: 'the lock is renewed' });

        await release();
        expect(await locks.countDocuments()).toBe(0);
    });

    const LOSS = `The lock '${KEY}' was lost while its callback was running, so another callback may have run at the same time.`;

    it('is told about the loss once, and still gets the result of its callback', async () => {
        const result = await instance.mongodash.withLock(KEY, async () => {
            await takeOverByOldVersion();
            return 'paid';
        });

        expect(result).toBe('paid');
        expect(errors).toEqual([LOSS]);
    });

    it('is told only once when a renewal found the loss before', async () => {
        const updateOne = sandbox.spy(locks, 'updateOne');
        const release = await hold(SHORT_MS);
        await takeOverByOldVersion();
        await waitUntil(() => updateOne.returnValues.length > 0, { intervalMs: 10, message: 'the holder tries to renew' });
        await updateOne.returnValues[0];

        await release();

        expect(errors).toEqual([LOSS]);
    });

    it('gets the error of its callback', async () => {
        const failure = new Error('declined');
        const result = instance.mongodash.withLock(KEY, async () => {
            await takeOverByOldVersion();
            throw failure;
        });

        await expect(result).rejects.toBe(failure);
        expect(errors).toEqual([LOSS]);
    });

    it('is not a holder whose renewal arrives after the release', async () => {
        const renewals = holdRenewals();
        const release = await hold(SHORT_MS);
        await waitUntil(() => renewals.results.length > 0, { intervalMs: 10, message: 'the holder tries to renew' });

        const released = release();
        await waitUntil(async () => (await readLock()) === null, { intervalMs: 10, message: 'the lock is released' });
        renewals.open();
        await released;

        expect(errors).toEqual([]);
    });
});
