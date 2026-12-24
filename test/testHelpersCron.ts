export interface TaskDocument {
    _id: string;
    runSince: Date;
    runImmediately: boolean;
    lockedTill: null | Date;
    runLog: { startedAt: Date; finishedAt: Date | null; error: string | null }[];
}

/** The interval of a task that a test starts itself. */
export const distantFuture = () => new Date('2100-01-01');

/** The interval of a task that runs once, `afterMs` from now. */
export function runOnceIn(afterMs = 0) {
    let calls = 0;
    return () => (calls++ === 0 ? new Date(Date.now() + afterMs) : distantFuture());
}
