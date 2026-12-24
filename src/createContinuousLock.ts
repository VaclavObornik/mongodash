import { Collection, Filter, ObjectId } from 'mongodb';
import { lockExpirationFields, LockExpirationOptions } from './lockExpiration';
import { replyWithin } from './mongoCompatibility';
import { onError } from './OnError';

type StopContinuousLock = () => Promise<void>;

/** Node.js fires a timer with a longer delay after 1 ms. */
export const LONGEST_TIMER_MS = 2 ** 31 - 1;

export function getRenewalDelay(lockTime: number): number {
    // Written so that NaN, the delay of a lock time that is not a number, ends up with the longest delay too.
    return lockTime / 5 <= LONGEST_TIMER_MS ? lockTime / 5 : LONGEST_TIMER_MS;
}

export interface CreateContinuousLockOptions<DocumentType> extends LockExpirationOptions {
    /**
     * Initial value of the lock property written by whoever acquired the lock.
     * When provided, every renewal becomes a compare-and-swap: the update only
     * succeeds if the lock still carries the previously-written value. If another
     * actor has taken over the lock in the meantime, `onLockLost` is invoked and
     * no further renewals are attempted. This prevents a slow renewal from
     * accidentally extending a lock that has already been stolen.
     */
    expectedInitialValue?: unknown;
    /**
     * Matches the document only while the caller owns the lock. When provided,
     * renewals stop, and `onLockLost` is invoked, once it no longer matches.
     */
    ownerFilter?: Filter<DocumentType>;
    /**
     * Invoked once when a renewal finds that we no longer own the lock. Only
     * fires with `expectedInitialValue` or `ownerFilter`. Renewals stop after
     * this callback.
     */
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
    let lastProlongPromise: Promise<unknown> = Promise.resolve(); // all errors have to be suppressed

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

    /** Should never throw! */
    return async () => {
        taskInProgress = false; // prevent next scheduling
        if (prolongLockTimeoutId) {
            clearTimeout(prolongLockTimeoutId);
        }
        await lastProlongPromise;
    };
}
