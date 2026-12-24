import { SpeedUpTimers } from '../../src/reactiveTasks/SpeedUpTimers';

const SECOND = 1000;
const HOUR = 60 * 60 * SECOND;
const DAY = 24 * HOUR;

describe('SpeedUpTimers', () => {
    let speedUps: { name: string; at: number }[];
    let timers: SpeedUpTimers;

    beforeEach(() => {
        jest.useFakeTimers({ now: 0 });
        jest.spyOn(process, 'uptime').mockImplementation(() => Date.now() / 1000);
        speedUps = [];
        timers = new SpeedUpTimers((name) => speedUps.push({ name, at: Date.now() }));
    });
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    it('share the timers of a long debounce, so that they cannot fill the memory', () => {
        for (let i = 0; i < 10_000; i++) {
            timers.add('tasks', DAY);
            jest.advanceTimersByTime(DAY / 10_000);
        }

        expect(timers.size).toBeLessThanOrEqual(1001);
    });

    it.each([0, 1, 200, 5 * SECOND, HOUR])('fire when a task with a debounce of %i ms is due, and at most a thousandth of it later', (debounceMs) => {
        jest.advanceTimersByTime(12_345);
        const dueAt = Date.now() + debounceMs;

        timers.add('tasks', debounceMs);
        jest.advanceTimersByTime(2 * debounceMs + 10);

        expect(speedUps).toHaveLength(1);
        expect(speedUps[0].at).toBeGreaterThanOrEqual(dueAt);
        expect(speedUps[0].at).toBeLessThanOrEqual(dueAt + Math.max(1, debounceMs / 1000));
        expect(timers.size).toBe(0);
    });

    it('fire for every collection and every debounce', () => {
        timers.add('a', SECOND);
        timers.add('b', SECOND);
        timers.add('a', 2 * SECOND);
        jest.advanceTimersByTime(3 * SECOND);

        expect(speedUps.map(({ name }) => name)).toEqual(['a', 'b', 'a']);
    });

    it('do not exist for a delay that Node.js would cut to 1 ms', () => {
        timers.add('tasks', 30 * DAY);

        expect(timers.size).toBe(0);
    });

    it('do not fire after clear()', () => {
        timers.add('tasks', SECOND);
        timers.clear();
        jest.advanceTimersByTime(2 * SECOND);

        expect(speedUps).toEqual([]);
        expect(timers.size).toBe(0);
    });
});
