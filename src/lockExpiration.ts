import { Document } from 'mongodb';

// The server clock decides when a lock expires, so that a wrong clock of one instance cannot break it. Older versions
// know only the plain field and the clock of the instance, so the server time is stored next to it.

export interface LockExpirationOptions {
    /** A TTL index deletes the document once the plain field passes, so it must not be in the past of the server. */
    ttlIndexed?: boolean;
}

/** Fields of a lock taken or renewed now, for update pipelines. */
export function lockExpirationFields(field: string, lockTimeMs: number, options?: LockExpirationOptions): Document {
    const now = Date.now();
    const clientTime = new Date(now + lockTimeMs);
    // Infinity, NaN and strings never gave a working lock, but $add would make the update fail.
    const serverTime = Number.isNaN(clientTime.getTime()) ? clientTime : { $add: ['$$NOW', clientTime.getTime() - now] };
    const value = options?.ttlIndexed ? { $max: [clientTime, serverTime] } : clientTime;
    return { [field]: value, [serverFieldOf(field)]: { value, serverTime } };
}

/** Holds the server time together with the value it belongs to: an old instance changes only the plain field. */
export function serverFieldOf(field: string): string {
    return `${field}ByServer`;
}

/** Aggregation expression, true also when the field is null or missing. */
export function isLockExpired(field: string): Document {
    const serverField = serverFieldOf(field);
    return {
        $cond: [{ $eq: [`$${serverField}.value`, `$${field}`] }, { $lt: [`$${serverField}.serverTime`, '$$NOW'] }, { $lt: [`$${field}`, new Date()] }],
    };
}
