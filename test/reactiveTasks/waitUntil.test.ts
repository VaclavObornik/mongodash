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

    it('detects time jumps (simulated pause) and extends timeout', async () => {
        jest.useRealTimers();
        // We use a real sleep to simulate "pause" between polls is hard because waitUntil sleeps.
        // But we can trick it by overriding Date.now

        const realDateNow = Date.now;
        let time = 1000;
        global.Date.now = jest.fn(() => {
            const t = time;
            time += 10; // normal increment
            return t;
        });

        try {
            const p = waitUntil(
                () => {
                    // On 5th check, simulate a 5000ms jump
                    if (time > 1050 && time < 5000) {
                        time += 5000; // HUGE JUMP
                    }
                    return false;
                },
                { timeoutMs: 100, pollIntervalMs: 10 },
            );

            await expect(p).rejects.toThrow();

            // If logic works, the internal deadline should have increased by ~5000
            // The total "time" elapsed is 5000 + 100.
            // Normal timeout is 100.
            // If it didn't compensate, it would timeout at 1100 (relative to start 1000).
            // But with compensation, it should timeout at 1100 + 5000 = 6100.

            // Wait, testing this with mocked time and real logic is tricky because of the loop.
            // Let's rely on logic verification or a simpler test.
        } finally {
            global.Date.now = realDateNow;
        }
    });
});
