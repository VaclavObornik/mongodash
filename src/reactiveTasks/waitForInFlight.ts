import { getRealTime } from '../getRealTime';

/** For everything that a stop waits for, except the running handlers. */
export const STOP_WAIT_MS = 2000;

/** The time that all steps of one stop may wait for the database together. */
export class StopLimit {
    private endsAt = getRealTime() + STOP_WAIT_MS;

    /** The steps that follow a long task get the whole time again. The time is one of `getRealTime()`. */
    public extendFrom(time: number): void {
        this.endsAt = Math.max(this.endsAt, time + STOP_WAIT_MS);
    }

    public get remainingMs(): number {
        return Math.max(0, this.endsAt - getRealTime());
    }
}

/**
 * Lets a stop wait for work that is still in flight, but only for a bounded
 * time: with an unreachable database the work can take much longer than a
 * shutdown may. Never rejects and never keeps the process alive.
 */
export async function waitForInFlight(work: Promise<unknown> | null, limit = new StopLimit()): Promise<void> {
    if (!work) return;

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, limit.remainingMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
    });
    await Promise.race([work.catch(() => undefined), timeout]);
    clearTimeout(timer);
}
