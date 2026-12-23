import { Document } from 'mongodb';

// A lock expires only when the clock of the server and the clock of the asking instance both say so. One wrong clock
// cannot break it, and older versions, which know only the plain field and the clock of the instance, still work.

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

/** Aggregation expression, true when an older version, which writes only the plain field, wrote the lock last. */
export function isWrittenByOldVersion(field: string): Document {
    return { $ne: [`$${serverFieldOf(field)}.value`, `$${field}`] };
}

/** Aggregation expression, true also when the field is null or missing. */
export function isLockExpired(field: string): Document {
    // The time of the request, not of its execution: after a stall of the database, a waiting request must not take a
    // lock before the holder can renew it.
    const isExpiredForClient = { $lt: [`$${field}`, new Date()] };
    const isExpiredForServer = { $or: [isWrittenByOldVersion(field), { $lt: [`$${serverFieldOf(field)}.serverTime`, '$$NOW'] }] };
    return { $and: [isExpiredForClient, isExpiredForServer] };
}
