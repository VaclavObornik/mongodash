import * as mongodb from 'mongodb';
import { BulkWriteOptions, ClientSession, Document, FindOneAndUpdateOptions } from 'mongodb';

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

/** `inTransaction()` is false after a commit too. The state is not in the public types of newer drivers. */
export function isTransactionAborted(session: ClientSession): boolean {
    return (session as unknown as { transaction?: { state?: string } }).transaction?.state === 'TRANSACTION_ABORTED';
}

interface CompatibleEJSON {
    stringify(value: unknown, options?: { relaxed?: boolean }): string;
}

function loadEJSON(): CompatibleEJSON {
    const driverBson = (mongodb as { BSON?: { EJSON: CompatibleEJSON } }).BSON;
    if (driverBson) {
        return driverBson.EJSON;
    }
    // The try block marks this require as optional for bundlers, so they do not fail when bson is not resolvable.
    try {
        return require('bson').EJSON;
    } catch (cause) {
        throw Object.assign(new Error('mongodash needs the "bson" package when used with a mongodb driver older than 4.9.'), { cause });
    }
}

/**
 * EJSON from the driver's own bson copy: bson rejects values created by another major version.
 * Drivers older than 4.9 do not re-export BSON.
 */
export const EJSON: CompatibleEJSON = loadEJSON();
