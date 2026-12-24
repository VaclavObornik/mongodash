import * as mongodb from 'mongodb';
import { BulkWriteOptions, ClientSession, Document, FindOneAndUpdateOptions, MongoError } from 'mongodb';

/**
 * Compatible options for findOneAndUpdate across MongoDB drivers v4, v5, v6, v7.
 * v5+ requires 'includeResultMetadata' to return the full result object.
 * v4 ignores this property.
 * Using Omit ensures we don't conflict with existing definition if it exists,
 * and explicitly adding it ensures it's allowed even if the base type lacks it.
 */
export interface CompatibleFindOneAndUpdateOptions extends Omit<FindOneAndUpdateOptions, 'includeResultMetadata'> {
    includeResultMetadata?: boolean;
}

/**
 * Compatible result for findOneAndUpdate.
 * Wraps the potential return shapes.
 * v4: { value: T, ok: 1, ... }
 * v7 (with includeResultMetadata): { value: T, ok: 1, ... }
 *
 * Accessing .value on this interface is safe.
 */
export interface CompatibleModifyResult<T extends Document = Document> {
    value?: T | null;
    ok?: number;
    lastErrorObject?: Document;
}

/**
 * Compatible options for bulkWrite.
 * Ensures strict typing.
 */
export type CompatibleBulkWriteOptions = BulkWriteOptions;

/** Seconds since epoch. Older bson has no `Timestamp#t`, bson 8 has no `getHighBits()`. */
export function getTimestampSeconds(timestamp: { t?: number; getHighBits?(): number }): number {
    return timestamp.t ?? timestamp.getHighBits!();
}

/** The driver creates a new object for every transaction of a session. Newer drivers do not have it in the public types. */
export function getCurrentTransaction(session: ClientSession): unknown {
    return (session as unknown as { transaction?: unknown }).transaction;
}

const ABORTED = 'TRANSACTION_ABORTED';
const watchedTransactions = new WeakSet<object>();
const abortedTransactions = new WeakSet<object>();

/** A later read with the session changes the state of an aborted transaction, so the abort is noted when it happens. */
export function watchForAbort(transaction: unknown): void {
    const watched = transaction as { transition?: (state: string) => unknown } | undefined;
    if (!watched || typeof watched.transition !== 'function' || watchedTransactions.has(watched)) return;

    watchedTransactions.add(watched);
    const transition = watched.transition;
    watched.transition = function (state: string) {
        if (state === ABORTED) abortedTransactions.add(watched);
        return transition.call(this, state);
    };
}

export function isTransactionAborted(transaction: unknown): boolean {
    const { state } = (transaction ?? {}) as { state?: string };
    return state === ABORTED || abortedTransactions.has(transaction as object);
}

/** Too large (`BSONObjectTooLarge`, and the older code of an update), and a failed validation of the collection. */
const REFUSED_DOCUMENT_CODES: unknown[] = [10334, 17419, 121];

/** True when the server will never accept this document. Other errors can go away with a later attempt. */
export function isDocumentRefused(error: unknown): boolean {
    return REFUSED_DOCUMENT_CODES.includes((error as MongoError).code);
}

interface CompatibleBSON {
    EJSON: { stringify(value: unknown, options?: { relaxed?: boolean }): string };
    calculateObjectSize(value: Document): number;
    serialize(value: Document, options?: { ignoreUndefined?: boolean; serializeFunctions?: boolean }): Uint8Array;
    deserialize(bytes: Uint8Array, options?: { bsonRegExp?: boolean; promoteValues?: boolean }): Document;
}

function loadBSON(): CompatibleBSON {
    const driverBson = (mongodb as { BSON?: CompatibleBSON }).BSON;
    if (driverBson) {
        return driverBson;
    }
    // The try block marks this require as optional for bundlers, so they do not fail when bson is not resolvable.
    try {
        return require('bson');
    } catch (cause) {
        throw Object.assign(new Error('mongodash needs the "bson" package when used with a mongodb driver older than 4.9.'), { cause });
    }
}

/**
 * From the driver's own bson copy: bson rejects values created by another major version.
 * Drivers older than 4.9 do not re-export BSON.
 */
export const { EJSON, calculateObjectSize, serialize, deserialize }: CompatibleBSON = loadBSON();
