import { Collection } from 'mongodb';
import { createSandbox, SinonSpy } from 'sinon';
import { WithLockOptions } from '../src';
import { getNewInstance, Instance, waitUntil } from './testHelpers';
import { shiftClientClock } from './testHelpersClock';

const KEY = 'key';
const HOUR_MS = 60 * 60 * 1000;

describe('withLock - waiting for the lock of somebody else', () => {
    const sandbox = createSandbox();
    let instance: Instance;
    let attempts: SinonSpy;
    let release: () => void;
    let holding: Promise<void>;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false });
        const released = new Promise<void>((resolve) => (release = resolve));
        await new Promise<void>((resolve) => {
            holding = instance.mongodash.withLock(KEY, () => {
                resolve();
                return released;
            });
        });
        attempts = sandbox.spy(instance.mongodash.getCollection('locks') as Collection<any>, 'findOneAndUpdate');
    });

    afterEach(async () => {
        release();
        await holding;
        sandbox.restore();
        await instance.cleanUpInstance();
    });

    const callWithLock = (options: WithLockOptions) => instance.mongodash.withLock(KEY, async () => 'done', options);

    async function measureRefusal(options: WithLockOptions): Promise<number> {
        const start = process.uptime();
        await expect(callWithLock(options)).rejects.toThrow('The lock is already acquired.');
        return (process.uptime() - start) * 1000;
    }

    it.each([[{ maxWaitForLock: Infinity }], [{ maxWaitForLock: Number.MAX_SAFE_INTEGER }], [{ maxWaitForLock: 60_000, startingDelay: 0 }]])(
        'gets the lock after a few attempts with %p',
        async (options) => {
            const result = callWithLock(options);
            await Promise.race([waitUntil(() => attempts.callCount >= 3), result]);
            release();

            expect(await result).toBe('done');
            expect(attempts.callCount).toBeLessThan(15);
        },
    );

    it.each([
        [1000, 1000],
        [500, 400],
    ])('waits for the whole maxWaitForLock of %p ms and not longer when the first pause takes %p ms', async (maxWaitForLock, startingDelay) => {
        const pauses = sandbox.spy(globalThis, 'setTimeout');

        expect(await measureRefusal({ maxWaitForLock, startingDelay })).toBeGreaterThan(maxWaitForLock * 0.9);

        const pausedMs = pauses.args.reduce((sum, [, ms]) => sum + ms!, 0);
        expect(pausedMs).toBeLessThan(maxWaitForLock * 1.1);
        expect(attempts.callCount).toBeGreaterThan(1);
    });

    it.each([[0], [-1]])('makes one attempt with maxWaitForLock %p', async (maxWaitForLock) => {
        await measureRefusal({ maxWaitForLock });

        expect(attempts.callCount).toBe(1);
    });

    it('does not wait longer when the clock is set back', async () => {
        const waited = measureRefusal({ maxWaitForLock: 500 });
        shiftClientClock(sandbox, -HOUR_MS);

        expect(await waited).toBeLessThan(3000);
    });

    it.each([
        ['20 seconds', { maxWaitForLock: Infinity }, 20_000],
        ['a third of maxWaitForLock', { maxWaitForLock: 30_000 }, 10_000],
        ['startingDelay when that is longer', { maxWaitForLock: 30_000, startingDelay: 12_000 }, 12_000],
    ])('pauses for %s at most', async (_name, options, longestPauseMs) => {
        const pauses: number[] = [];
        sandbox.stub(globalThis, 'setTimeout').callsFake(((resume: () => void, ms: number) => {
            pauses.push(ms);
            if (pauses.length === 20) release();
            return setImmediate(resume);
        }) as unknown as typeof setTimeout);

        expect(await callWithLock(options)).toBe('done');
        expect(Math.max(...pauses)).toBe(longestPauseMs);
    });
});
