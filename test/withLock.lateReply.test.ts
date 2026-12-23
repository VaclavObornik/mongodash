import { Collection } from 'mongodb';
import { createSandbox, SinonSpy } from 'sinon';
import { getNewInstance, Instance, waitUntil } from './testHelpers';

jest.setTimeout(20_000);

const KEY = 'key';

describe('withLock - a late reply of the server', () => {
    const sandbox = createSandbox();
    let instance: Instance;
    let locks: Collection<any>;
    let updateOne: SinonSpy;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false });
        locks = instance.mongodash.getCollection('locks') as Collection<any>;
        updateOne = sandbox.spy(locks, 'updateOne');
    });

    afterEach(async () => {
        sandbox.restore();
        await instance.cleanUpInstance();
    });

    /** The server takes the lock at once, but the caller gets the reply only after the event. */
    function delayNextReply(event: () => Promise<unknown>) {
        const findOneAndUpdate = locks.findOneAndUpdate.bind(locks);
        const stub = sandbox.stub(locks, 'findOneAndUpdate').callsFake(async (...args: Parameters<typeof findOneAndUpdate>) => {
            stub.restore();
            const reply = await findOneAndUpdate(...args);
            await event();
            return reply;
        });
    }

    const waitMs = (ms: number) => {
        const start = Date.now();
        return waitUntil(() => Date.now() - start > ms, { intervalMs: 5 });
    };

    /** Takes the lock once it has expired and keeps it until the returned function is called. */
    async function takeOver(): Promise<() => Promise<void>> {
        let release!: () => void;
        let holding!: Promise<void>;
        await new Promise<void>((resolve, reject) => {
            const callback = () => {
                resolve();
                return new Promise<void>((finish) => (release = finish));
            };
            holding = instance.mongodash.withLock(KEY, callback, { startingDelay: 10 });
            holding.catch(reject);
        });
        return async () => {
            release();
            await holding;
        };
    }

    it('the caller waits when the lock expired and another caller took it', async () => {
        const events: string[] = [];
        let releaseSecond!: () => Promise<void>;
        delayNextReply(async () => {
            releaseSecond = await takeOver();
            events.push('second is in');
        });

        const first = instance.mongodash.withLock(KEY, async () => void events.push('first is in'), { expireIn: 300, maxWaitForLock: 5000 });
        const refusals = async () => (await Promise.all(updateOne.returnValues)).filter(({ matchedCount }) => matchedCount === 0);
        await waitUntil(async () => (await refusals()).length > 0 || events.includes('first is in'), { intervalMs: 5, message: 'the first caller goes on' });
        events.push('second leaves');
        await releaseSecond();
        await first;

        expect(events).toEqual(['second is in', 'second leaves', 'first is in']);
    });

    it('the caller is refused when it does not want to wait', async () => {
        const { withLock, isLockAlreadyAcquiredError } = instance.mongodash;
        let releaseSecond!: () => Promise<void>;
        delayNextReply(async () => (releaseSecond = await takeOver()));
        const callback = sandbox.spy(async () => undefined);

        const outcome = await withLock(KEY, callback, { expireIn: 300, maxWaitForLock: 0 }).catch((error) => error);

        expect(isLockAlreadyAcquiredError(outcome, KEY)).toBe(true);
        expect(callback.callCount).toBe(0);
        await releaseSecond();
    });

    it('the lock is renewed before the callback when nobody took it', async () => {
        let acquired: any;
        delayNextReply(async () => {
            acquired = await locks.findOne({ _id: KEY });
            await waitMs(1700);
        });

        const held = await instance.mongodash.withLock(KEY, () => locks.findOne({ _id: KEY }), { expireIn: 4000 });

        expect(held.lockId).toEqual(acquired.lockId);
        expect(held.expiresAt.getTime()).toBeGreaterThanOrEqual(acquired.expiresAt.getTime() + 1700);
        expect(held.expiresAtByServer.serverTime.getTime()).toBeGreaterThan(acquired.expiresAtByServer.serverTime.getTime());
    });

    /** Delays the replies of the first renewals and returns how long every renewal took. */
    function delayRenewals(count: number, event: (n: number) => Promise<unknown>): number[] {
        updateOne.restore();
        const originalUpdateOne = locks.updateOne.bind(locks);
        const durations: number[] = [];
        let calls = 0;
        updateOne = sandbox.stub(locks, 'updateOne').callsFake(async (...args: Parameters<typeof originalUpdateOne>) => {
            const n = ++calls;
            const sentAt = Date.now();
            const reply = await originalUpdateOne(...args);
            if (n <= count) await event(n);
            durations.push(Date.now() - sentAt);
            return reply;
        });
        return durations;
    }

    it('the callback starts only after a renewal whose reply came in time', async () => {
        delayNextReply(() => waitMs(850));
        const durations = delayRenewals(1, () => waitMs(850));
        let durationsBeforeCallback: number[] = [];

        await instance.mongodash.withLock(KEY, async () => void (durationsBeforeCallback = [...durations]), { expireIn: 2000, maxWaitForLock: 0 });

        expect(durationsBeforeCallback.length).toBeGreaterThanOrEqual(2);
        expect(durationsBeforeCallback.pop()).toBeLessThan(800);
    });

    it('the caller gives up its lock when no reply comes in time', async () => {
        const { withLock, isLockAlreadyAcquiredError } = instance.mongodash;
        delayNextReply(() => waitMs(450));
        delayRenewals(Infinity, () => waitMs(450));
        const callback = sandbox.spy(async () => undefined);

        const outcome = await withLock(KEY, callback, { expireIn: 1000, maxWaitForLock: 0 }).catch((error) => error);

        expect(isLockAlreadyAcquiredError(outcome, KEY)).toBe(true);
        expect(callback.callCount).toBe(0);
        expect(updateOne.callCount).toBe(3);
        expect(await locks.countDocuments()).toBe(0);
    });

    it('the caller that gives up leaves the lock of the next holder alone', async () => {
        const { withLock, isLockAlreadyAcquiredError } = instance.mongodash;
        let releaseSecond!: () => Promise<void>;
        let lockOfSecond: any;
        delayNextReply(() => waitMs(130));
        delayRenewals(3, async (n) => {
            await waitMs(130);
            if (n < 3) return;
            releaseSecond = await takeOver();
            lockOfSecond = await locks.findOne({ _id: KEY });
        });

        const outcome = await withLock(KEY, async () => undefined, { expireIn: 300, maxWaitForLock: 0 }).catch((error) => error);

        expect(isLockAlreadyAcquiredError(outcome, KEY)).toBe(true);
        expect(await locks.findOne({ _id: KEY })).toEqual(lockOfSecond);
        await releaseSecond();
    });

    it.each([
        ['the acquire takes 3.2 s', 3200, 0],
        ['the acquire takes 0.6 s and the first renewal 3.2 s', 600, 3200],
        ['the acquire takes 0.9 s and the first renewal 3.2 s', 900, 3200],
    ])('never lets two callers in when %s and the lock lasts 2 s', async (_name, acquireMs, renewalMs) => {
        let active = 0;
        let mostActive = 0;
        const callback = async () => {
            mostActive = Math.max(mostActive, ++active);
            await waitMs(1000);
            active--;
        };
        const options = { expireIn: 2000, maxWaitForLock: 12_000, startingDelay: 10 };
        delayRenewals(1, () => waitMs(renewalMs));
        let second!: Promise<void>;
        delayNextReply(async () => {
            second = instance.mongodash.withLock(KEY, callback, options);
            await waitMs(acquireMs);
        });

        await instance.mongodash.withLock(KEY, callback, options);
        await second;

        expect(mostActive).toBe(1);
    });

    it.each([
        [500, 120, 0],
        [500, 199, 0],
        [500, 200, 1],
        [15_000, 5999, 0],
        [15_000, 6000, 1],
        [-5, 1000, 0],
        [Infinity, 1000, 0],
    ])('with expireIn %p, a reply after %i ms causes %i extra writes', async (expireIn, replyMs, extraWrites) => {
        const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        delayNextReply(async () => clock.tick(replyMs));
        let writes = NaN;

        await instance.mongodash.withLock(KEY, async () => void (writes = updateOne.callCount), { expireIn });

        expect(writes).toBe(extraWrites);
    });
});
