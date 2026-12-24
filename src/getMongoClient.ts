'use strict';
import { MongoClient, MongoClientOptions } from 'mongodb';

let mongoClientInstance: MongoClient;
/**
 * Whether {@link init} created {@link mongoClientInstance} itself (uri mode). A
 * client handed in by the caller is theirs to close; one we created must be
 * closed before we replace it, otherwise a retried init() abandons it with its
 * connection pool and topology monitor still running.
 */
let clientIsSelfCreated = false;

/** Returns the client that `init()` uses. */
export function getMongoClient(): MongoClient {
    if (!mongoClientInstance) {
        throw Error('The mongodash.init() has to be called first.');
    }
    return mongoClientInstance;
}

type ReadyClientOptions = {
    /** Your own client, instead of `uri`. */
    mongoClient: MongoClient;
};
type UriOptions = {
    /** Connection string. Mongodash works in the database that is named in it. */
    uri: string;
    /** Options of the driver. */
    clientOptions?: MongoClientOptions;
};
export type InitOptions = ReadyClientOptions | UriOptions;

function refuseUnacknowledgedWrites(client: MongoClient): void {
    if (client.options?.writeConcern?.w === 0) {
        throw new Error(
            "A MongoDB client with the write concern 'w: 0' is not supported: MongoDB does not answer its writes, and mongodash needs the answers for its locks and tasks.",
        );
    }
}

export async function init(options: InitOptions): Promise<void> {
    // init() is retryable, and a previous attempt may have connected before a
    // later step failed. Release the client we created then, so we never leak it.
    if (mongoClientInstance && clientIsSelfCreated) {
        const previous = mongoClientInstance;
        clientIsSelfCreated = false;
        // Unset BEFORE closing: otherwise getMongoClient() hands out a client
        // that is being torn down if anything calls it during the retry.
        mongoClientInstance = undefined as unknown as MongoClient;
        await previous.close().catch(() => undefined);
    }

    const { mongoClient, uri, clientOptions } = options as Partial<ReadyClientOptions & UriOptions>;
    if (mongoClient !== undefined) {
        if (clientOptions !== undefined) {
            throw new Error('It is not possible use clientOptions with ready mongoClient instance.');
        }
        if (uri !== undefined) {
            throw new Error('It is not possible use uri with ready mongoClient instance.');
        }
        refuseUnacknowledgedWrites(mongoClient);
        mongoClientInstance = mongoClient;
    } else if (uri !== undefined) {
        const client = new MongoClient(uri, clientOptions);
        refuseUnacknowledgedWrites(client);
        try {
            await client.connect();
        } catch (err) {
            // init() is retryable (e.g. the app started before MongoDB was
            // reachable). Close the half-open client so a retry does not leave
            // its topology monitoring running, and leave the module-level
            // instance unset so getMongoClient() keeps reporting "not inited".
            await client.close().catch(() => undefined);
            throw err;
        }
        mongoClientInstance = client;
        clientIsSelfCreated = true;
    } else {
        throw new Error('The `mongoClient` or the connection `uri` parameter has to be specified.');
    }
}
