import * as mongodb from 'mongodb';
import { BulkWriteOptions, Document, FindOneAndUpdateOptions } from 'mongodb';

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

/** Seconds since epoch. `Timestamp#t` is missing in drivers v4 and v5, `getHighBits()` in v8. */
export function getTimestampSeconds(timestamp: { t?: number; getHighBits?(): number }): number {
    return timestamp.t ?? timestamp.getHighBits!();
}

interface CompatibleEJSON {
    stringify(value: unknown, options?: { relaxed?: boolean }): string;
}

/**
 * EJSON from the driver's own bson copy: bson rejects values created by another major version.
 * Early v4 drivers do not re-export BSON.
 */
export const EJSON: CompatibleEJSON = (mongodb as { BSON?: { EJSON: CompatibleEJSON } }).BSON?.EJSON ?? require('bson').EJSON;
