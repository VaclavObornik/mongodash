import { waitUntil } from '../../src/testing/waitUntil';

describe('waitUntil', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('resolves when condition is met immediately', async () => {
        await waitUntil(() => true);
    });

    it('resolves when condition is met after some time', async () => {
        let satisfied = false;
        setTimeout(() => {
            satisfied = true;
        }, 100);
        const promise = waitUntil(() => satisfied, { pollIntervalMs: 10 });
        await jest.advanceTimersByTimeAsync(100);
        await promise;
    });

    it('throws error on timeout', async () => {
        const rejection = expect(waitUntil(() => false, { timeoutMs: 100, pollIntervalMs: 10 })).rejects.toThrow(/waitUntil timeout/);
        await jest.advanceTimersByTimeAsync(110);
        await rejection;
    });

    it('checks once more when the last sleep ends after the timeout', async () => {
        let satisfied = false;
        setTimeout(() => (satisfied = true), 900);
        const promise = waitUntil(() => satisfied, { timeoutMs: 1000, pollIntervalMs: 800 });
        await jest.advanceTimersByTimeAsync(1600);
        await promise;
    });

    it('counts the time of a slow condition', async () => {
        const slowCondition = jest.fn(() => new Promise<boolean>((resolve) => setTimeout(resolve, 200, false)));
        const rejection = expect(waitUntil(slowCondition, { timeoutMs: 1000, pollIntervalMs: 50 })).rejects.toThrow(/waitUntil timeout/);
        await jest.advanceTimersByTimeAsync(1200);
        expect(slowCondition).toHaveBeenCalledTimes(5);
        await rejection;
    });

    it('ends with the timeout although a test has frozen the date', async () => {
        jest.useFakeTimers({ now: 0, doNotFake: ['setTimeout'] });
        await expect(waitUntil(() => false, { timeoutMs: 20, pollIntervalMs: 5 })).rejects.toThrow(/waitUntil timeout/);
        expect(Date.now()).toBe(0);
    });

    it('takes an error of the condition as "not yet"', async () => {
        const condition = jest.fn().mockRejectedValueOnce(new Error('not connected yet')).mockResolvedValue(true);
        const promise = waitUntil(condition);
        await jest.advanceTimersByTimeAsync(50);
        await promise;
        expect(condition).toHaveBeenCalledTimes(2);
    });

    it('says why the last check failed', async () => {
        const typo = new TypeError('orders is not defined');
        const rejection = expect(
            waitUntil(
                () => {
                    throw typo;
                },
                { timeoutMs: 100 },
            ),
        ).rejects.toMatchObject({
            message: 'waitUntil timeout after 100ms (adjusted for pauses). The last check failed: orders is not defined',
            cause: typo,
        });
        await jest.advanceTimersByTimeAsync(200);
        await rejection;
    });

    it('does not mention an error when the last check ended without one', async () => {
        const condition = jest.fn().mockRejectedValueOnce(new Error('not connected yet')).mockResolvedValue(false);
        const rejection = expect(waitUntil(condition, { timeoutMs: 100 })).rejects.toThrow(/^waitUntil timeout after 100ms \(adjusted for pauses\)$/);
        await jest.advanceTimersByTimeAsync(200);
        await rejection;
    });

    it.each(['timeoutMs', 'pollIntervalMs', 'stabilityDurationMs'])('refuses a %s that is not a number', async (option) => {
        for (const value of ['5s', NaN, null]) {
            await expect(waitUntil(() => true, { [option]: value })).rejects.toThrow(`'${option}' must be a number of milliseconds, but it is `);
        }
    });

    it('respects stability duration', async () => {
        let callCount = 0;
        const condition = jest.fn(() => {
            callCount++;
            return true;
        });

        const promise = waitUntil(condition, { stabilityDurationMs: 100, pollIntervalMs: 20 });
        await jest.advanceTimersByTimeAsync(100);
        await promise;

        // Initial success + 100ms with 20ms polls
        expect(callCount).toBe(6);
    });

    it('resets stability if condition flips to false', async () => {
        let calls = 0;
        const condition = () => {
            calls++;
            if (calls === 2) return false; // Flip to false once
            return true;
        };

        let resolved = false;
        const promise = waitUntil(condition, { stabilityDurationMs: 50, pollIntervalMs: 10 }).then(() => (resolved = true));

        // Stable again since 20ms (the third check)
        await jest.advanceTimersByTimeAsync(69);
        expect(resolved).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        await promise;
    });

    it('does not count a pause of the process', async () => {
        let satisfied = false;
        const promise = waitUntil(() => satisfied, { timeoutMs: 100, pollIntervalMs: 10 });
        await jest.advanceTimersByTimeAsync(25);
        jest.setSystemTime(Date.now() + 60_000);
        await jest.advanceTimersByTimeAsync(50);
        satisfied = true; // Some checks after the pause, because the last check comes without a longer timeout too
        await jest.advanceTimersByTimeAsync(10);
        await promise;
    });
});
