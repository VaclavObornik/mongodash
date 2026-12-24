import * as mongodb from 'mongodb';
import { BSONSerializeOptions, BulkWriteOptions, ClientSession, Collection, Document, FindOneAndUpdateOptions, MongoClient, MongoError } from 'mongodb';

/** Without `includeResultMetadata`, drivers 6 and newer reply with the document alone, and the older ones always with `{ value }`. */
export interface CompatibleFindOneAndUpdateOptions extends Omit<FindOneAndUpdateOptions, 'includeResultMetadata'> {
    includeResultMetadata?: boolean;
}

/** The reply of every driver with `includeResultMetadata: true`. */
export interface CompatibleModifyResult<T extends Document = Document> {
    value?: T | null;
    ok?: number;
    lastErrorObject?: Document;
}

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
        // Throws when the commit was faster than an abort by a closed client.
        transition.call(this, state);
        if (state === ABORTED) abortedTransactions.add(watched);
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

const REPLY_LIMIT_MS = 30 * 1000;

/**
 * Options of one operation, missing in the types of the driver. Without them, it waits for ever on a connection that was cut without a word.
 * After the limit, the driver closes the connection and repeats the operation once, but not a write of many documents. The server does not
 * carry out a repeated write twice.
 */
export function replyWithin(limitMs = REPLY_LIMIT_MS): object {
    return { socketTimeoutMS: Math.min(Math.max(limitMs, 1000), REPLY_LIMIT_MS) };
}

const MAX_TIMER_MS = 2 ** 31 - 1;

/** The same for `Db.command()`, which is never repeated. Drivers from 6.13 on know only the signal there, and 6.0 to 6.12 have no limit. */
export function commandReplyWithin(client: MongoClient, limitMs = REPLY_LIMIT_MS): object {
    // The signal also runs while the driver waits for a server. That wait has its own limit, and 0 means none.
    const selectionMs = client.options.serverSelectionTimeoutMS || MAX_TIMER_MS;
    return { ...replyWithin(limitMs), signal: AbortSignal.timeout(Math.min(limitMs + selectionMs, MAX_TIMER_MS)) };
}

/**
 * MongoDB also stores text that is not valid UTF-8, and it cuts characters of valid text in some error messages.
 * Without this option, the driver refuses the whole reply.
 */
export const ANY_TEXT = { enableUtf8Validation: false };

/** For every id that is sent back to the server. A client with `promoteBuffers` reads a UUID as plain bytes, which is another id. */
export const EXACT_IDS = { promoteBuffers: false, ...ANY_TEXT };

/** Values as they are stored, whatever the options of the client are. The driver refuses `useBigInt64` together with raw values. */
export const EXACT_VALUES = { ...EXACT_IDS, promoteValues: false, useBigInt64: false };

/** The types of drivers 4.x do not know `useBigInt64`. */
type NumberOptions = BSONSerializeOptions & { useBigInt64?: boolean };

/** For values of the app in an own collection of mongodash, which reads all numbers as plain ones. */
export function getNumberOptions({ bsonOptions }: { bsonOptions?: NumberOptions }): NumberOptions {
    return { promoteValues: bsonOptions?.promoteValues, promoteLongs: bsonOptions?.promoteLongs, useBigInt64: bsonOptions?.useBigInt64 };
}

/** An exact value in the form in which the client reads it. */
export function toClientValue<T>(value: T, { bsonOptions }: Pick<Collection, 'bsonOptions'>): T {
    return bsonOptions?.promoteBuffers ? (deserialize(serialize({ value } as Document), bsonOptions).value as T) : value;
}

interface CompatibleBSON {
    EJSON: { stringify(value: unknown, options?: { relaxed?: boolean }): string };
    calculateObjectSize(value: Document): number;
    serialize(value: Document, options?: { ignoreUndefined?: boolean; serializeFunctions?: boolean }): Uint8Array;
    deserialize(bytes: Uint8Array, options?: BSONSerializeOptions): Document;
}

/**
 * From the driver's own bson copy: bson rejects values created by another major version.
 * The typings of driver 4.x do not declare the `BSON` export.
 */
export const { EJSON, calculateObjectSize, serialize, deserialize } = (mongodb as unknown as { BSON: CompatibleBSON }).BSON;

/** Every major version of the driver has its own one. Undefined for 4.x, which does not mark its values. */
const getBsonVersion = (value: unknown): unknown => (value as Record<symbol, unknown>)[Symbol.for('@@mdb.bson.version')];

/**
 * A driver refuses the values of another major version. One such value, read or sent, would keep the change stream closed for good.
 * The id of a session shows the version without a request.
 */
export function assertClientOfSameDriver(client: MongoClient): void {
    const session = client.startSession?.();
    if (!session) return;
    const { id } = session.id as { id: unknown };
    session.endSession().catch(() => undefined);
    if (getBsonVersion(id) === getBsonVersion(mongodb.ObjectId.prototype)) return;
    throw new Error(
        `Reactive tasks cannot work with this MongoClient: it comes from another major version of the package 'mongodb' ` +
            `than the one that mongodash uses. 'npm ls mongodb' shows both. Install the version of the client in your app, ` +
            `see https://vaclavobornik.github.io/mongodash/initialization.`,
    );
}
