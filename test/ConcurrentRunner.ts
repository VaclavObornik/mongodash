import { ConcurrentRunner } from '../src/ConcurrentRunner';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const advance = (ms: number) => jest.advanceTimersByTimeAsync(ms);

describe('ConcurrentRunner', () => {
    let runner: ConcurrentRunner;
    let tasks: string[] = [];

    beforeEach(() => {
        jest.useFakeTimers();
        tasks = [];
    });

    afterEach(async () => {
        const stopped = runner?.stop();
        await jest.runOnlyPendingTimersAsync();
        await stopped;
        jest.useRealTimers();
    });

    it('should run tasks periodically', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.registerSource('col1', { minPollMs: 10, maxPollMs: 100, jitterMs: 0 });

        let callCount = 0;
        runner.start(async (name) => {
            tasks.push(name);
            callCount++;
        });

        await advance(50);
        expect(callCount).toBeGreaterThan(1);
        expect(tasks[0]).toBe('col1');
    });

    it('doubles the pause after every empty poll, up to maxPollMs', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.registerSource('col1', { minPollMs: 10, maxPollMs: 100, jitterMs: 0 });
        const polledAt: number[] = [];

        runner.start(async () => void polledAt.push(Date.now()));
        await advance(450);

        const pauses = polledAt.slice(1).map((at, index) => at - polledAt[index]);
        expect(pauses).toEqual([10, 20, 40, 80, 100, 100, 100]);
    });

    it('should respect concurrency', async () => {
        runner = new ConcurrentRunner({ concurrency: 2 });
        runner.registerSource('col1', { minPollMs: 100, maxPollMs: 100, jitterMs: 0 });
        runner.registerSource('col2', { minPollMs: 100, maxPollMs: 100, jitterMs: 0 });
        runner.registerSource('col3', { minPollMs: 100, maxPollMs: 100, jitterMs: 0 });

        let running = 0;
        let maxRunning = 0;

        runner.start(async (_name) => {
            running++;
            maxRunning = Math.max(maxRunning, running);
            await sleep(50);
            running--;
        });

        // Trigger speedups to ensure they all want to run
        runner.speedUp('col1');
        runner.speedUp('col2');
        runner.speedUp('col3');

        await advance(200);
        expect(maxRunning).toBe(2);
    });

    it.each([0.5, 1.9])('runs one worker with the concurrency %p', async (concurrency) => {
        runner = new ConcurrentRunner({ concurrency });
        runner.registerSource('col1', { minPollMs: 10, maxPollMs: 100, jitterMs: 0 });
        runner.registerSource('col2', { minPollMs: 10, maxPollMs: 100, jitterMs: 0 });

        runner.start(async (name) => {
            tasks.push(name);
            await sleep(1000);
        });

        await advance(50);
        expect(tasks).toHaveLength(1);
    });

    it('an explicit concurrency of 0 runs no workers (pre-2.9.0 planner-only semantics)', async () => {
        runner = new ConcurrentRunner({ concurrency: 0 });
        runner.registerSource('col1', { minPollMs: 10, maxPollMs: 100, jitterMs: 0 });

        let callCount = 0;
        runner.start(async () => {
            callCount++;
        });

        await advance(50);
        expect(callCount).toBe(0);
    });

    it('should speed up execution', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        // Long poll time
        runner.registerSource('col1', { minPollMs: 1000, maxPollMs: 1000, jitterMs: 0 });

        let callCount = 0;
        runner.start(async (_name) => {
            callCount++;
        });

        await advance(50); // Let it run once
        const initialCount = callCount;

        runner.speedUp('col1');
        await advance(10); // Should run almost immediately

        expect(callCount).toBeGreaterThan(initialCount);
    });

    it('should reset backoff on speedUp', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.registerSource('col1', { minPollMs: 50, maxPollMs: 1000, jitterMs: 0 });

        let callCount = 0;
        runner.start(async () => {
            callCount++;
        });

        // Wait enough time for backoff to increase significantly
        await advance(300);

        const countBeforeSpeedUp = callCount;
        runner.speedUp('col1');
        await advance(60); // Should run immediately and then again after minPollMs (50ms)

        expect(callCount).toBe(countBeforeSpeedUp + 2);
    });

    it('should continue running tasks if work is found', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.registerSource('col1', { minPollMs: 100, maxPollMs: 1000, jitterMs: 0 });

        let workItems = 5;

        runner.start(async () => {
            if (workItems > 0) {
                workItems--;
                runner.speedUp('col1');
            }
        });

        await advance(50); // Should process all 5 items very quickly, much faster than minPollMs * 5
        expect(workItems).toBe(0);
    });

    it('should handle errors in task execution gracefully', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.registerSource('col1', { minPollMs: 10, maxPollMs: 100, jitterMs: 0 });

        let callCount = 0;
        runner.start(async () => {
            callCount++;
            if (callCount === 1) {
                throw new Error('Task failed');
            }
        });

        await advance(50);
        // Should continue processing despite the error
        expect(callCount).toBeGreaterThan(1);
    });

    it('should throw error when registering duplicate source', () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.registerSource('col1', { minPollMs: 100, maxPollMs: 100, jitterMs: 0 });
        expect(() => runner.registerSource('col1', { minPollMs: 100, maxPollMs: 100, jitterMs: 0 })).toThrow('Source col1 is already registered');
    });

    it('should handle dynamic registration of collections', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.start(async (name) => {
            tasks.push(name);
        });

        await advance(20);
        runner.registerSource('col1', { minPollMs: 10, maxPollMs: 100, jitterMs: 0 });

        await advance(50);
        expect(tasks).toContain('col1');
    });

    it('should ignore speedUp for unknown collections', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.registerSource('col1', { minPollMs: 1000, maxPollMs: 1000, jitterMs: 0 });

        let callCount = 0;
        runner.start(async () => {
            callCount++;
        });

        await advance(20); // Let it run once
        const initialCount = callCount;

        // Should not crash or affect anything
        runner.speedUp('unknown-collection');

        await advance(50);
        // Should not have triggered an extra run for col1 (still sleeping)
        expect(callCount).toBe(initialCount);
    });

    it('ignores a second start(), so it runs no more workers than the concurrency', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.registerSource('col1', { minPollMs: 10, maxPollMs: 100, jitterMs: 0 });
        runner.registerSource('col2', { minPollMs: 10, maxPollMs: 100, jitterMs: 0 });
        const poll = async (name: string) => {
            tasks.push(name);
            await sleep(1000);
        };

        runner.start(poll);
        runner.start(poll);

        await advance(50);
        expect(tasks).toHaveLength(1);
    });

    it('should handle stop being called multiple times', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.start(async () => {
            // no-op
        });

        await runner.stop();
        await runner.stop(); // Should be safe
    });

    it.each([
        ['an hour', 60 * 60 * 1000],
        ['30 days', 30 * 24 * 60 * 60 * 1000],
    ])('goes on polling when the clock is set back by %s', async (_name, correction) => {
        let polls = 0;
        runner = new ConcurrentRunner({ concurrency: 2 });
        runner.registerSource('col1', { minPollMs: 100, maxPollMs: 100, jitterMs: 0 });
        runner.start(async () => void polls++);
        await advance(50);
        const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');

        jest.setSystemTime(Date.now() - correction);
        await advance(1000);

        expect(polls).toBeGreaterThanOrEqual(10);
        expect(polls).toBeLessThanOrEqual(13);
        setTimeoutSpy.mock.calls.forEach(([, ms]) => expect(ms).toBeLessThanOrEqual(100));
    });

    // ------------------------------------------------------------------
    // Scheduler-race regressions. Each `it` pins a specific behaviour
    // introduced by the "close three scheduler races" refactor.
    // ------------------------------------------------------------------

    it('start() resets source schedule so a restart polls immediately despite prolonged nextRunAt', async () => {
        // High minPoll so the worker's natural back-off is much longer
        // than this test's window. Without the source reset in start()
        // the restarted worker would inherit a `nextRunAt = ~now + 1s`
        // set by prolongNextRun in the previous cycle and sleep the rest
        // of that 1s before noticing any new work.
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.registerSource('col1', { minPollMs: 1000, maxPollMs: 1000, jitterMs: 0 });

        let callCount = 0;
        const callback = async () => {
            callCount++;
        };

        // Cycle 1: one poll + worker enters sleep with prolonged nextRunAt.
        runner.start(callback);
        await advance(30);
        expect(callCount).toBeGreaterThanOrEqual(1);

        // Stop mid-sleep. Source metadata (nextRunAt ~= now + 1000) persists.
        await runner.stop();

        const callsAfterRestart = callCount;

        // Cycle 2: restart. If start() resets nextRunAt to `now`, the
        // fresh worker polls immediately. Without the reset the first
        // iteration would compute timeToWait from the stale 1000ms value
        // and sleep ~950ms, missing our 100ms assertion window.
        runner.start(callback);
        await advance(100);

        expect(callCount).toBeGreaterThan(callsAfterRestart);
    });

    it('poll.setNextRunAt() after a concurrent speedUp does not push the signal back into the future', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.registerSource('col1', { minPollMs: 5000, maxPollMs: 5000, jitterMs: 0 });

        let callCount = 0;
        let signalled = false;
        runner.start(async (_name, poll) => {
            callCount++;
            if (!signalled) {
                signalled = true;
                runner.speedUp('col1');
                poll.setNextRunAt(Date.now() + 60 * 60 * 1000);
            }
        });

        await advance(200);
        expect(callCount).toBeGreaterThanOrEqual(2);
    });

    it('poll.setNextRunAt() applies when nothing changed the schedule during the poll', async () => {
        runner = new ConcurrentRunner({ concurrency: 1 });
        runner.registerSource('col1', { minPollMs: 50, maxPollMs: 50, jitterMs: 0 });

        let callCount = 0;
        runner.start(async (_name, poll) => {
            callCount++;
            poll.setNextRunAt(Date.now() + 1000);
        });

        await advance(200);
        expect(callCount).toBe(1);
    });

    it('poll.setNextRunAt() from an older poll does not override the schedule of a newer poll', async () => {
        runner = new ConcurrentRunner({ concurrency: 2 });
        runner.registerSource('col1', { minPollMs: 5000, maxPollMs: 5000, jitterMs: 0 });

        let releaseOlderPoll!: () => void;
        const olderPollGate = new Promise<void>((resolve) => (releaseOlderPoll = resolve));
        let callCount = 0;
        runner.start(async (_name, poll) => {
            callCount++;
            if (callCount === 1) {
                await olderPollGate;
                poll.setNextRunAt(Date.now() + 60 * 60 * 1000);
            } else if (callCount === 2) {
                poll.setNextRunAt(Date.now() + 50);
            }
        });

        try {
            await advance(20);
            runner.speedUp('col1');
            await advance(20);
            expect(callCount).toBe(2);
            releaseOlderPoll();

            await advance(300);
            expect(callCount).toBeGreaterThanOrEqual(3);
        } finally {
            releaseOlderPoll();
        }
    });

    it('poll.setNextRunAt() from an older poll can still move the next poll earlier', async () => {
        runner = new ConcurrentRunner({ concurrency: 2 });
        runner.registerSource('col1', { minPollMs: 5000, maxPollMs: 5000, jitterMs: 0 });

        let releaseOlderPoll!: () => void;
        const olderPollGate = new Promise<void>((resolve) => (releaseOlderPoll = resolve));
        let releaseNewerPoll!: () => void;
        const newerPollGate = new Promise<void>((resolve) => (releaseNewerPoll = resolve));
        let callCount = 0;
        runner.start(async (_name, poll) => {
            callCount++;
            if (callCount === 1) {
                await olderPollGate;
                poll.setNextRunAt(Date.now() + 50);
            } else if (callCount === 2) {
                await newerPollGate;
            }
        });

        try {
            await advance(20);
            runner.speedUp('col1');
            await advance(20);
            expect(callCount).toBe(2);
            releaseOlderPoll();

            await advance(300);
            expect(callCount).toBeGreaterThanOrEqual(3);
        } finally {
            releaseOlderPoll();
            releaseNewerPoll();
        }
    });
});
