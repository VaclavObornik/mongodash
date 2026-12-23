import { Collection } from 'mongodb';
import { createSandbox, SinonSpy } from 'sinon';
import { WithLockOptions } from '../src';
import { getNewInstance, Instance, waitUntil } from './testHelpers';

jest.setTimeout(40_000);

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
            holding = instance.mongodash.withLock(KEY, callback, { startingDelay: 10, maxWaitForLock: 20_000 });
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

        const first = instance.mongodash.withLock(KEY, async () => void events.push('first is in'), { expireIn: 300, maxWaitForLock: 60_000 });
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

    /** Both clocks that measure the replies. They stand still until they are moved. */
    function takeClocks() {
        const date = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        let upMs = 0;
        sandbox.stub(process, 'uptime').callsFake(() => upMs / 1000);
        const passUptime = async (ms: number) => void (upMs += ms);
        const passDate = async (ms: number) => date.setSystemTime(Date.now() + ms);
        const pass = (ms: number) => Promise.all([passUptime(ms), passDate(ms)]);
        return { pass, passUptime, passDate };
    }

    /** Calls the event before the replies of the first renewals. */
    function delayRenewals(count: number, event: (n: number) => Promise<unknown>) {
        updateOne.restore();
        const originalUpdateOne = locks.updateOne.bind(locks);
        let calls = 0;
        updateOne = sandbox.stub(locks, 'updateOne').callsFake(async (...args: Parameters<typeof originalUpdateOne>) => {
            const n = ++calls;
            const reply = await originalUpdateOne(...args);
            if (n <= count) await event(n);
            return reply;
        });
    }

    const LATE_MS = 1600;
    const options = { expireIn: 2000, maxWaitForLock: 10_000 };

    async function expectRefusal(callOptions: WithLockOptions) {
        const { withLock, isLockAlreadyAcquiredError } = instance.mongodash;
        const callback = sandbox.spy(async () => undefined);

        const outcome = await withLock(KEY, callback, callOptions).catch((error) => error);

        expect(isLockAlreadyAcquiredError(outcome, KEY)).toBe(true);
        expect(callback.callCount).toBe(0);
    }

    it.each([
        [500, 120, 0],
        [500, 399, 0],
        [500, 400, 1],
        [15_000, 11_999, 0],
        [15_000, 12_000, 1],
        [-5, 1000, 0],
        [Infinity, 1000, 0],
    ])('with expireIn %p, a reply after %i ms causes %i extra writes', async (expireIn, replyMs, extraWrites) => {
        const clocks = takeClocks();
        delayNextReply(() => clocks.pass(replyMs));
        let writes = NaN;

        await instance.mongodash.withLock(KEY, async () => void (writes = updateOne.callCount), { expireIn, maxWaitForLock: 60_000 });

        expect(writes).toBe(extraWrites);
    });

    it('the lock is renewed before the callback when nobody took it', async () => {
        const clocks = takeClocks();
        let acquired: any;
        delayNextReply(async () => {
            acquired = await locks.findOne({ _id: KEY });
            await clocks.pass(LATE_MS);
        });

        const held = await instance.mongodash.withLock(KEY, () => locks.findOne({ _id: KEY }), options);

        expect(held.lockId).toEqual(acquired.lockId);
        expect(held.expiresAt.getTime()).toBeGreaterThanOrEqual(acquired.expiresAt.getTime() + LATE_MS / 2);
    });

    it('the callback starts only after a renewal whose reply came in time', async () => {
        const clocks = takeClocks();
        delayNextReply(() => clocks.pass(LATE_MS));
        delayRenewals(2, () => clocks.pass(LATE_MS));
        let writes = NaN;

        await instance.mongodash.withLock(KEY, async () => void (writes = updateOne.callCount), options);

        expect(writes).toBe(3);
    });

    it.each([
        ['three renewals', 10_000, 3],
        ['the renewals that fit in the wait', 3000, 1],
        ['no renewal when the wait is over', 1000, 0],
    ])('the caller gives up its lock after %s when no reply comes in time', async (_name, maxWaitForLock, writes) => {
        const clocks = takeClocks();
        delayNextReply(() => clocks.pass(LATE_MS));
        delayRenewals(Infinity, () => clocks.pass(LATE_MS));

        await expectRefusal({ expireIn: 2000, maxWaitForLock });

        expect(updateOne.callCount).toBe(writes);
        expect(await locks.countDocuments()).toBe(0);
    });

    it('the callback does not start when the confirming renewal fails', async () => {
        const clocks = takeClocks();
        const failure = new Error('no primary');
        delayNextReply(() => clocks.pass(LATE_MS));
        delayRenewals(1, () => Promise.reject(failure));
        const callback = sandbox.spy(async () => undefined);

        await expect(instance.mongodash.withLock(KEY, callback, options)).rejects.toBe(failure);

        expect(callback.callCount).toBe(0);
        expect(await locks.countDocuments()).toBe(0);
    });

    it('a failed release is only reported when the caller gives up', async () => {
        const errors: Error[] = [];
        instance.setOnError((error) => errors.push(error));
        const clocks = takeClocks();
        const failure = new Error('no primary');
        delayNextReply(() => clocks.pass(LATE_MS));
        delayRenewals(Infinity, () => clocks.pass(LATE_MS));
        sandbox.stub(locks, 'deleteOne').rejects(failure);

        await expectRefusal(options);

        expect(errors).toEqual([failure]);
    });

    it('the next attempt takes the lock anew when the previous one failed to release it', async () => {
        instance.setOnError(() => undefined);
        const clocks = takeClocks();
        delayNextReply(() => clocks.pass(LATE_MS));
        delayRenewals(3, () => clocks.pass(LATE_MS));
        const deleteOne = sandbox.stub(locks, 'deleteOne').rejects(new Error('no primary'));
        let remainingMs = NaN;

        await instance.mongodash.withLock(
            KEY,
            async () => {
                expect(deleteOne.callCount).toBe(1);
                remainingMs = (await locks.findOne({ _id: KEY })).expiresAt.getTime() - Date.now();
            },
            { expireIn: 2000, maxWaitForLock: 60_000 },
        );

        expect(remainingMs).toBe(2000);
    });

    it('the time of the confirming renewals counts when the caller decides whether another attempt fits in', async () => {
        const clocks = takeClocks();
        delayNextReply(() => clocks.passUptime(LATE_MS));
        delayRenewals(Infinity, () => Promise.all([clocks.passUptime(LATE_MS), clocks.passDate(200)]));

        await expectRefusal({ expireIn: 2000, maxWaitForLock: 900 });
    });

    const lockOfAnother = { _id: KEY, lockId: 'another', expiresAt: new Date('2100-01-01') };
    const giveLockToAnother = () => locks.replaceOne({ _id: KEY }, lockOfAnother);

    it('the caller that gives up leaves the lock of the next holder alone', async () => {
        const clocks = takeClocks();
        delayNextReply(() => clocks.pass(LATE_MS));
        delayRenewals(3, async (n) => {
            await clocks.pass(LATE_MS);
            if (n === 3) await giveLockToAnother();
        });

        await expectRefusal(options);

        expect(await locks.findOne({ _id: KEY })).toEqual(lockOfAnother);
    });

    describe.each([
        ['the clock of the instance is set back', LATE_MS, -500],
        ['the machine is suspended, which stops the other clock', 0, LATE_MS],
    ])('when %s', (_name, uptimeMs, dateMs) => {
        it.each(['acquire', 'confirming renewal'])('a late reply of the %s is noticed', async (lateWrite) => {
            const clocks = takeClocks();
            const loseLock = async () => {
                await giveLockToAnother();
                await Promise.all([clocks.passUptime(uptimeMs), clocks.passDate(dateMs)]);
            };
            const isAcquireLate = lateWrite === 'acquire';
            delayNextReply(isAcquireLate ? loseLock : () => clocks.pass(LATE_MS));
            // The caller finds out that it lost the lock from the next renewal. After that, its wait is over.
            const endWait = () => clocks.passDate(100_000);
            delayRenewals(Infinity, (n) => (n === 1 && !isAcquireLate ? loseLock() : endWait()));

            await expectRefusal(options);

            expect(await locks.findOne({ _id: KEY })).toEqual(lockOfAnother);
        });
    });

    it.each([
        ['the acquire takes 3.2 s', 3200, 0],
        ['the acquire takes 0.6 s and the first renewal 3.2 s', 600, 3200],
        ['the acquire takes 1.7 s and the confirming renewal 3.2 s', 1700, 3200],
    ])('never lets two callers in when %s and the lock lasts 2 s', async (_name, acquireMs, renewalMs) => {
        let active = 0;
        let mostActive = 0;
        const callback = async () => {
            mostActive = Math.max(mostActive, ++active);
            await waitMs(1000);
            active--;
        };
        const callOptions = { expireIn: 2000, maxWaitForLock: 20_000, startingDelay: 10 };
        delayRenewals(1, () => waitMs(renewalMs));
        let second!: Promise<void>;
        delayNextReply(async () => {
            second = instance.mongodash.withLock(KEY, callback, callOptions);
            await waitMs(acquireMs);
        });

        await instance.mongodash.withLock(KEY, callback, callOptions);
        await second;

        expect(mostActive).toBe(1);
    });
});
