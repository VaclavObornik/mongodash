import { Document, ObjectId } from 'mongodb';
import { getRenewalDelay } from './createContinuousLock';
import { lockExpirationFields, serverFieldOf } from './lockExpiration';
import { replyWithin } from './mongoCompatibility';

/** Both attempts of the driver end before the lock does, also when it was renewed a moment before the next renewal. */
export const replyBeforeLockEnds = (lockTimeMs: number) => replyWithin(2 * getRenewalDelay(lockTimeMs)) as { socketTimeoutMS: number };

/**
 * A claim that ends with an error may still be stored, because its reply can get lost or wait for the replication. So every
 * claim keeps an own id and the values that it replaces next to the server time of its lock. The end of the lock removes them.
 */
export function createClaim(lockField: string, lockTimeMs: number, replacedValues: Document) {
    // A text, because a client from another major version of the driver refuses an ObjectId of this one.
    const id = new ObjectId().toHexString();
    const serverField = serverFieldOf(lockField);
    const { [lockField]: expiration, [serverField]: serverTime } = lockExpirationFields(lockField, lockTimeMs);
    const { socketTimeoutMS } = replyBeforeLockEnds(lockTimeMs);

    return {
        lockFields: { [lockField]: expiration, [serverField]: { ...serverTime, claim: { ...replacedValues, id } } },
        // The server ends the claim before the driver does. Otherwise it could take the task later, when nobody waits for it.
        options: { socketTimeoutMS, maxTimeMS: Math.ceil(0.8 * socketTimeoutMS) },
        /** Matches the task until its lock is renewed or ends, or until somebody else takes it. */
        filter: { [lockField]: expiration, [`${serverField}.claim.id`]: id },
    };
}
