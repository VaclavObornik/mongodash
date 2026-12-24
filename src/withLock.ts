'use strict';

import { Collection, MongoError, ObjectId } from 'mongodb';
import { inspect } from 'util';
import { createContinuousLock, getRenewalDelay } from './createContinuousLock';
import { getOwnCollection } from './getCollection';
import { startStopwatch } from './getRealTime';
import { isLockExpired, lockExpirationFields } from './lockExpiration';
import { CompatibleFindOneAndUpdateOptions, CompatibleModifyResult, replyWithin } from './mongoCompatibility';
import { onError } from './OnError';
import { isTooLongForDate } from './parseInterval';

export type LockKey = string | number | ObjectId;

export type LockCallback<T> = () => Promise<T>;

interface LockDocument {
    _id: string;
    expiresAt: Date;
    lockId: string;
}

export type WithLockOptions = {
    /** How long to wait for the lock (ms). With `0`, there is one attempt. Default: 3000. */
    maxWaitForLock?: number;
    /** The first pause between two attempts (ms). The next ones are longer. Default: 50. */
    startingDelay?: number;
    /** How long the lock lasts after its process has died (ms). It is renewed, so the callback can take longer. Default: 15000. */
    expireIn?: number;
};

const lockAcquiredMessage = 'The lock is already acquired.';
const expirationKey = 'expiresAt';
const maxLateRenewals = 3;
// Without it, a caller with a very long wait would sleep for hours next to a free lock.
const maxPauseMs = 20 * 1000;

let collectionPromise: Promise<Collection<LockDocument>> | null = null;
async function getLockerCollection() {
    if (!collectionPromise) {
        const setup = (async () => {
            const collection = getOwnCollection<LockDocument>('locks');
            await collection.createIndexes([{ key: { [expirationKey]: 1 }, name: 'expiresAtIndex', expireAfterSeconds: 0 }], replyWithin());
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

/** With a `key`, `true` only for the lock with this key. */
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
        throw new TypeError(`withLock(): the key must be a string, a number or an ObjectId, got ${inspect(key)}.`);
    }
    return `${key}`;
}

function checkExpireIn(expireIn: unknown): void {
    if (typeof expireIn !== 'number' || !(expireIn > 0) || isTooLongForDate(expireIn)) {
        throw new TypeError(`withLock(): 'expireIn' must be a positive, finite number of milliseconds, got ${inspect(expireIn)}.`);
    }
}

function checkWaitingTime(name: string, value: unknown): void {
    if (typeof value !== 'number' || Number.isNaN(value)) {
        throw new TypeError(`withLock(): '${name}' must be a number of milliseconds, got ${inspect(value)}.`);
    }
}

/**
 * Runs the callback while no other call with the same key runs, on all instances. Throws `LockAlreadyAcquiredError` when it does not
 * get the lock in time.
 */
export async function withLock<T>(key: LockKey, callback: LockCallback<T>, options?: WithLockOptions): Promise<T> {
    const _options = options ?? {};
    const maxWaitForLock = _options.maxWaitForLock ?? 3 * 1000;
    const startingDelay = _options.startingDelay ?? 50;
    const expireIn = _options.expireIn ?? 15 * 1000;
    checkExpireIn(expireIn);
    checkWaitingTime('maxWaitForLock', maxWaitForLock);
    checkWaitingTime('startingDelay', startingDelay);

    // A text, because a client from another major version of the driver refuses an ObjectId of this one.
    const lockId = new ObjectId().toHexString();
    const stringKey = getLockName(key);
    const getWaitedMs = startStopwatch();

    const collection = await getLockerCollection();

    const getExpirationFields = () => lockExpirationFields(expirationKey, expireIn, { ttlIndexed: true });
    // A renewal reaches the server one reply time and one renewal delay after the previous write, so both must fit in expireIn.
    const maxReplyMs = expireIn - getRenewalDelay(expireIn);
    // The driver repeats a request once, so both attempts have to fit.
    const replyLimit = replyWithin(maxReplyMs / 2);

    const releaseLock = async () => collection.deleteOne({ _id: stringKey, lockId }, replyLimit);

    let lastAttemptMs = 0;
    const acquireLock = async () => {
        const getAttemptMs = startStopwatch();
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
                { upsert: true, returnDocument: 'after', includeResultMetadata: true, ...replyLimit } as CompatibleFindOneAndUpdateOptions,
            );
            isAcquired = (result as unknown as CompatibleModifyResult<LockDocument>).value?.lockId === lockId;

            for (let n = 0; isAcquired && getReplyMs() >= maxReplyMs; n++) {
                const isWaitOver = getWaitedMs() >= maxWaitForLock;
                if (isWaitOver || n === maxLateRenewals) {
                    await releaseLock().catch(onError);
                    isAcquired = false;
                    break;
                }
                getReplyMs = startStopwatch();
                const { matchedCount } = await collection.updateOne({ _id: stringKey, lockId }, [{ $set: getExpirationFields() }], replyLimit);
                isAcquired = matchedCount > 0;
            }
        } catch (err) {
            if ([11000, 11001].includes(<number>(err as MongoError).code)) {
                throw new LockAlreadyAcquiredError(key);
            }
            await releaseLock().catch(onError); // the failed request can have taken the lock
            throw err;
        } finally {
            lastAttemptMs = getAttemptMs();
        }
        if (!isAcquired) {
            throw new LockAlreadyAcquiredError(key);
        }
    };

    const growthLimitMs = Math.max(startingDelay, maxWaitForLock / 3);

    for (let pauseMs = Math.max(startingDelay, 1); ; pauseMs *= 2) {
        try {
            await acquireLock();
            break;
        } catch (err) {
            // The last attempt starts early enough to end in time.
            const restMs = maxWaitForLock - getWaitedMs() - lastAttemptMs;
            if (!isLockAlreadyAcquiredError(err, key) || restMs <= 0) {
                throw err;
            }
            const randomMultiplier = 1 + Math.random() * 0.2;
            await new Promise((resolve) => setTimeout(resolve, Math.min(pauseMs * randomMultiplier, growthLimitMs, maxPauseMs, restMs)));
        }
    }

    const stopContinuousLock = createContinuousLock(collection, stringKey, expirationKey, expireIn, { ownerFilter: { lockId }, ttlIndexed: true });

    const endLock = async () => {
        const [, { deletedCount }] = await Promise.all([stopContinuousLock(), releaseLock()]);
        if (deletedCount === 0) {
            throw new Error(`The lock '${stringKey}' was lost while its callback was running, so another callback may have run at the same time.`);
        }
    };

    try {
        return await callback();
    } finally {
        // The callback decides the outcome. A lock that could not be released expires on its own.
        await endLock().catch(onError);
    }
}
