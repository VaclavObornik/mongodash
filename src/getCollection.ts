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

export function getCollection<T extends Document>(name: string): Collection<T> {
    return openCollection(name);
}

/** For decisions that need the newest version of a document. A secondary may not have it yet. */
export function getPrimaryCollection<T extends Document>(name: string): Collection<T> {
    return openCollection(name, { readPreference: 'primary' });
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
