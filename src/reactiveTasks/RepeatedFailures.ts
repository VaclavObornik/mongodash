const REMINDER_INTERVAL_MS = 60 * 60 * 1000;

type Failure = { code?: unknown; message: string };

/** Two failures of the same cause give the same text. Messages of network errors contain the number of the connection. */
export function getCause(error: Failure): string {
    return String(error.code ?? error.message.replace(/\d+/g, '#'));
}

/** Decides what a lasting failure tells `onError`: each cause once, and again every hour until it is over. */
export class RepeatedFailures {
    private reportedAt = new Map<string, number>();

    public shouldReport(error: Failure): boolean {
        const cause = getCause(error);
        const reportedAt = this.reportedAt.get(cause);
        if (reportedAt !== undefined && Date.now() - reportedAt < REMINDER_INTERVAL_MS) return false;
        this.reportedAt.set(cause, Date.now());
        return true;
    }

    public reset(): void {
        this.reportedAt.clear();
    }
}
