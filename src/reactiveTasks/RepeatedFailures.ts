import { getRealTime } from '../getRealTime';

const REMINDER_INTERVAL_MS = 60 * 60 * 1000;
/** Keeps the memory bounded. */
const MAX_CAUSES = 10_000;

type Failure = { code?: unknown; message: string };

/** Two failures of the same cause give the same text. Messages of network errors contain the number of the connection. */
export function getCause(error: Failure): string {
    return String(error.code ?? error.message.replace(/\d+/g, '#'));
}

/** Decides what a lasting failure tells `onError`: each cause once, and again every hour until it is over. */
export class RepeatedFailures {
    private reportedAt = new Map<string, number>();
    private _failuresInARow = 0;
    private lastFailureAt = 0;

    /** @param tolerated So many failures in a row are not worth a report. */
    constructor(private readonly tolerated = 0) {}

    public get failuresInARow(): number {
        return this._failuresInARow;
    }

    /** Every failure must come here: the call also counts it. */
    public shouldReport(error: Failure): boolean {
        const now = getRealTime();
        // Another instance may have led meanwhile, so nobody told this one that the failure was over.
        if (now - this.lastFailureAt >= REMINDER_INTERVAL_MS) this.reset();
        this.lastFailureAt = now;
        this._failuresInARow += 1;
        if (this._failuresInARow <= this.tolerated) return false;

        const cause = getCause(error);
        const reportedAt = this.reportedAt.get(cause);
        if (reportedAt !== undefined && now - reportedAt < REMINDER_INTERVAL_MS) return false;
        if (this.reportedAt.size >= MAX_CAUSES) this.reportedAt.clear();
        this.reportedAt.set(cause, now);
        return true;
    }

    public reset(): void {
        this.reportedAt.clear();
        this._failuresInARow = 0;
    }
}
