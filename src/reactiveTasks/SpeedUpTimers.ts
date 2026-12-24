import { LONGEST_TIMER_MS } from '../createContinuousLock';
import { getRealTime } from '../getRealTime';

/** So a task starts at most a thousandth of its debounce late. */
const STEPS_PER_DEBOUNCE = 1000;

/** Wakes the workers when a planned task is due. Without it they find the task a bit later, with the next regular poll. */
export class SpeedUpTimers {
    private timers = new Map<string, NodeJS.Timeout>();

    constructor(private speedUp: (tasksCollectionName: string) => void) {}

    public get size(): number {
        return this.timers.size;
    }

    /** Tasks that are due at almost the same time share a timer. One for every change would fill the memory during a long debounce. */
    public add(tasksCollectionName: string, debounceMs: number): void {
        const stepMs = Math.max(1, debounceMs / STEPS_PER_DEBOUNCE);
        const now = getRealTime();
        // Rounded up, because a poll just before the due time finds nothing.
        const step = Math.ceil((now + debounceMs) / stepMs);
        const delayMs = Math.ceil(step * stepMs - now);
        const key = JSON.stringify([tasksCollectionName, debounceMs, step]);
        if (delayMs > LONGEST_TIMER_MS || this.timers.has(key)) return;

        const timer = setTimeout(() => {
            this.timers.delete(key);
            this.speedUp(tasksCollectionName);
        }, delayMs);
        // A long debounce must not keep the process alive.
        timer.unref?.();
        this.timers.set(key, timer);
    }

    public clear(): void {
        this.timers.forEach((timer) => clearTimeout(timer));
        this.timers.clear();
    }
}
