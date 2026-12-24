'use strict';

import { Collection, CollectionOptions, Document } from 'mongodb';
import { getMongoClient } from './getMongoClient';

export type CollectionFactory = <T extends Document>(name: string) => Collection<T> | null;

let collectionFactory: CollectionFactory | null;

export type InitOptions = {
    /**
     * @deprecated
     * @experimental
     * @description Only for testing purposes, this method can be removed in a future version of mongodash
     * The method allows to configure the getCollection method to provide singletons, which can be used
     * in automated test to control database query results and simulate exceptions
     */
    collectionFactory: CollectionFactory | null;
};

export function init(options: InitOptions): void {
    collectionFactory = options.collectionFactory;
}

export function reset(): void {
    collectionFactory = null;
}

let depthCallCounter = 0;

/** A secondary may not have the newest version of a document yet, and a majority read does not see a write with `w: 1` at once. */
export const NEWEST_VERSION = { readPreference: 'primary', readConcern: { level: 'local' } } as const;

/** Whatever the client is set to. Its options can turn numbers into objects, and then no count or error code equals a number. */
export const OWN_COLLECTION_OPTIONS = { ...NEWEST_VERSION, promoteValues: true, promoteLongs: true, useBigInt64: false };

/** Returns a collection of the default database of the connection. */
export function getCollection<T extends Document>(name: string): Collection<T> {
    return openCollection(name);
}

/** For the documents of the app. Their values come in the form in which the client reads them. */
export function getPrimaryCollection<T extends Document>(name: string): Collection<T> {
    return openCollection(name, NEWEST_VERSION);
}

/** For every collection of mongodash itself. A read of values of the app needs `getNumberOptions()` too. */
export function getOwnCollection<T extends Document>(name: string): Collection<T> {
    return openCollection(name, OWN_COLLECTION_OPTIONS);
}

function openCollection<T extends Document>(name: string, options?: CollectionOptions): Collection<T> {
    try {
        depthCallCounter++;
        if (collectionFactory && depthCallCounter === 1) {
            const collection: Collection<T> | null = collectionFactory(name);
            if (collection) {
                return collection;
            }
        }
        return getMongoClient().db().collection<T>(name, options);
    } finally {
        depthCallCounter--;
    }
}
