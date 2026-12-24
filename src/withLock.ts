'use strict';

import { Collection, MongoError, ObjectId } from 'mongodb';
import { createContinuousLock, getRenewalDelay } from './createContinuousLock';
import { getOwnCollection } from './getCollection';
import { startStopwatch } from './getRealTime';
import { isLockExpired, lockExpirationFields } from './lockExpiration';
import { CompatibleFindOneAndUpdateOptions, CompatibleModifyResult } from './mongoCompatibility';
import { onError } from './OnError';

export type LockKey = string | number | ObjectId;

export type LockCallback<T> = () => Promise<T>;

interface LockDocument {
    _id: string;
    expiresAt: Date;
    lockId: ObjectId;
}

export type WithLockOptions = {
    maxWaitForLock?: number;
    startingDelay?: number;
    expireIn?: number;
};

const lockAcquiredMessage = 'The lock is already acquired.';
const expirationKey = 'expiresAt';
const maxLateRenewals = 3;

let collectionPromise: Promise<Collection<LockDocument>> | null = null;
async function getLockerCollection() {
    if (!collectionPromise) {
        const setup = (async () => {
            const collection = getOwnCollection<LockDocument>('locks');
            await collection.createIndex({ [expirationKey]: 1 }, { name: 'expiresAtIndex', expireAfterSeconds: 0 });
            return collection;
        })().catch((err) => {
            // A failed setup is not kept, or no lock would work until the process restarts. A newer one stays.
            if (collectionPromise === setup) {
                collectionPromise = null;
            }
            throw err;
        });
        collectionPromise = setup;
    }
    return collectionPromise;
}

export function reset(): void {
    collectionPromise = null;
}

export class LockAlreadyAcquiredError extends Error {
    constructor(public readonly key: LockKey) {
        super(lockAcquiredMessage);
        this.name = 'LockAlreadyAcquiredError';
    }
}

export function isLockAlreadyAcquiredError(err: unknown, key?: LockKey): boolean {
    const rightError = err instanceof LockAlreadyAcquiredError;
    if (!rightError) {
        return false;
    }
    return key === undefined || key === null || `${err.key}` === `${key}`;
}

function getLockName(key: unknown): string {
    // Every object without its own toString() would share one lock, "[object Object]".
    const toText = typeof key === 'symbol' ? undefined : (key as object | null | undefined)?.toString;
    if (!toText || toText === Object.prototype.toString) {
        throw new TypeError('The lock key must be a string, a number or an ObjectId.');
    }
    return `${key}`;
}

function checkExpireIn(expireIn: unknown): void {
    const isDuration = typeof expireIn === 'number' && expireIn > 0;
    if (!isDuration || Number.isNaN(new Date(Date.now() + expireIn).getTime())) {
        throw new TypeError('expireIn must be a positive, finite number of milliseconds.');
    }
}

export async function withLock<T>(key: LockKey, callback: LockCallback<T>, options?: WithLockOptions): Promise<T> {
    const _options = options ?? {};
    const maxWaitForLock = _options.maxWaitForLock ?? 3 * 1000;
    const startingDelay = _options.startingDelay ?? 50;
    const expireIn = _options.expireIn ?? 15 * 1000;
    checkExpireIn(expireIn);

    const lockId = new ObjectId();
    const stringKey = getLockName(key);
    const maxDate = new Date(Date.now() + maxWaitForLock);

    const collection = await getLockerCollection();

    const releaseLock = async () => {
        await collection.deleteOne({ _id: stringKey, lockId });
    };

    const getExpirationFields = () => lockExpirationFields(expirationKey, expireIn, { ttlIndexed: true });
    // A renewal reaches the server one reply time and one renewal delay after the previous write, so both must fit in expireIn.
    const maxReplyMs = expireIn - getRenewalDelay(expireIn);

    let lastAcquireDuration = 0;
    const acquireLock = async () => {
        const start = Date.now();
        let getReplyMs = startStopwatch();
        let isAcquired: boolean;
        try {
            // $expr is not allowed in the filter of an upsert, so the update itself keeps a lock that is still valid.
            // A document without an expiration is not a lock: the upsert then fails with a duplicate key.
            const newLock = { _id: '$_id', lockId, ...getExpirationFields() };
            // The lock may still belong to this call when its previous attempt failed to release it.
            const isFree = { $or: [isLockExpired(expirationKey), { $eq: ['$lockId', lockId] }] };
            const result = await collection.findOneAndUpdate(
                { _id: stringKey, [expirationKey]: { $type: 'date' } },
                [{ $replaceWith: { $cond: [isFree, newLock, '$$ROOT'] } }],
                { upsert: true, returnDocument: 'after', includeResultMetadata: true } as CompatibleFindOneAndUpdateOptions,
            );
            isAcquired = lockId.equals((result as unknown as CompatibleModifyResult<LockDocument>).value?.lockId as ObjectId);

            for (let n = 0; isAcquired && getReplyMs() >= maxReplyMs; n++) {
                const isWaitOver = Date.now() >= maxDate.getTime();
                if (isWaitOver || n === maxLateRenewals) {
                    await releaseLock().catch(onError);
                    isAcquired = false;
                    break;
                }
                getReplyMs = startStopwatch();
                const { matchedCount } = await collection.updateOne({ _id: stringKey, lockId }, [{ $set: getExpirationFields() }]);
                isAcquired = matchedCount > 0;
            }
        } catch (err) {
            if ([11000, 11001].includes(<number>(err as MongoError).code)) {
                throw new LockAlreadyAcquiredError(key);
            }
            await releaseLock().catch(onError); // the lock could be possible acquired
            throw err;
        } finally {
            lastAcquireDuration = Date.now() - start;
        }
        if (!isAcquired) {
            throw new LockAlreadyAcquiredError(key);
        }
    };

    const maxDelay = Math.max(startingDelay, maxWaitForLock / 3);

    for (let n = 0; n < Number.MAX_SAFE_INTEGER; n++) {
        try {
            await acquireLock();
            break;
        } catch (err) {
            const randomMultiplier = Math.random() * (1.2 - 1) + 1; // replaces random(1, 1.2, true)
            let waitTime = Math.min(2 ** n * randomMultiplier * startingDelay, maxDelay);
            let nextTime = new Date(Date.now() + waitTime);

            const ultimateAttemptStart = new Date(maxDate.getTime() - lastAcquireDuration);
            const restTime = ultimateAttemptStart.getTime() - Date.now();
            if (nextTime >= ultimateAttemptStart && restTime >= startingDelay) {
                waitTime = restTime;
                nextTime = ultimateAttemptStart;
            }

            if (isLockAlreadyAcquiredError(err, key) && nextTime <= ultimateAttemptStart) {
                await new Promise((resolve) => setTimeout(resolve, waitTime));
            } else {
                throw err;
            }
        }
    }

    const stopContinuousLock = createContinuousLock(collection, stringKey, expirationKey, expireIn, { ownerFilter: { lockId }, ttlIndexed: true });

    try {
        return await callback();
    } finally {
        // The callback decides the outcome. A lock that could not be released expires on its own.
        await Promise.all([stopContinuousLock(), releaseLock()]).catch(onError);
    }
}
