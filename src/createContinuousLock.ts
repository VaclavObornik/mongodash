import { Collection, Filter, ObjectId } from 'mongodb';
import { lockExpirationFields, LockExpirationOptions } from './lockExpiration';
import { replyWithin } from './mongoCompatibility';
import { onError } from './OnError';

type StopContinuousLock = () => Promise<void>;

/** Node.js fires a timer with a longer delay after 1 ms. */
export const LONGEST_TIMER_MS = 2 ** 31 - 1;

export function getRenewalDelay(lockTime: number): number {
    // This way round, NaN gives the longest delay too.
    return lockTime / 5 <= LONGEST_TIMER_MS ? lockTime / 5 : LONGEST_TIMER_MS;
}

export interface CreateContinuousLockOptions<DocumentType> extends LockExpirationOptions {
    /**
     * The value that the caller wrote when it took the lock. With it, a renewal changes the lock only while the value is still this one or
     * one of an earlier renewal, so a slow one cannot extend a lock that somebody else has taken.
     */
    expectedInitialValue?: unknown;
    /** Matches the document only while the caller owns the lock. The renewals end when it does not match any more. */
    ownerFilter?: Filter<DocumentType>;
    /** Called once, when a renewal finds that the lock is lost. Without one of the two options above, no renewal can find that out. */
    onLockLost?: () => void;
}

export function createContinuousLock<DocumentType extends { _id: string | ObjectId }>(
    collection: Collection<DocumentType>,
    documentId: DocumentType['_id'],
    lockProperty: keyof DocumentType,
    lockTime: number,
    options?: CreateContinuousLockOptions<DocumentType>,
): StopContinuousLock {
    let taskInProgress = true;
    let prolongLockTimeoutId: ReturnType<typeof setTimeout> | null = null;
    let lastProlongPromise: Promise<unknown> = Promise.resolve(); // must never reject

    const casEnabled = options?.expectedInitialValue !== undefined;
    if (casEnabled && options?.ttlIndexed) {
        // The server computes the value of a ttlIndexed lock, so there would be nothing to compare the next renewal with.
        throw new Error('expectedInitialValue cannot be used with ttlIndexed.');
    }
    // A renewal that failed may still have been written, so its value stays here until the next successful one.
    let ownValues: unknown[] = [options?.expectedInitialValue];
    let lockLostNotified = false;

    function scheduleLockProlong() {
        prolongLockTimeoutId = setTimeout(() => {
            prolongLockTimeoutId = null;
            lastProlongPromise = (async () => {
                try {
                    if (!taskInProgress) return;
                    const newFields = lockExpirationFields(lockProperty as string, lockTime, options);
                    const filter = {
                        ...options?.ownerFilter,
                        _id: documentId,
                        ...(casEnabled && { [lockProperty]: { $in: ownValues } }),
                    } as Filter<DocumentType>;

                    const newValue = newFields[lockProperty as string];
                    ownValues = [...ownValues, newValue];
                    const result = await collection.updateOne(filter, [{ $set: newFields }], replyWithin(getRenewalDelay(lockTime)));

                    if ((casEnabled || options?.ownerFilter) && result.matchedCount === 0) {
                        taskInProgress = false;
                        if (!lockLostNotified) {
                            lockLostNotified = true;
                            try {
                                options?.onLockLost?.();
                            } catch (err) {
                                onError(err as Error);
                            }
                        }
                        return;
                    }
                    ownValues = [newValue];
                } catch (err) {
                    onError(err as Error);
                } finally {
                    if (taskInProgress) {
                        scheduleLockProlong();
                    }
                }
            })();
        }, getRenewalDelay(lockTime));
    }

    scheduleLockProlong();

    /** Also waits for a renewal that is on its way. Never rejects. */
    return async () => {
        taskInProgress = false;
        if (prolongLockTimeoutId) {
            clearTimeout(prolongLockTimeoutId);
        }
        await lastProlongPromise;
    };
}
