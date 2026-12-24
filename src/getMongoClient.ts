'use strict';
import { MongoClient, MongoClientOptions } from 'mongodb';

let mongoClientInstance: MongoClient;
/** Only a client that init() has created itself is closed here. One from the app belongs to the app. */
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
    // An init() that is called again: the first one can have connected before it failed.
    if (mongoClientInstance && clientIsSelfCreated) {
        const previous = mongoClientInstance;
        clientIsSelfCreated = false;
        // Before the close, or getMongoClient() could return a client that is closing.
        mongoClientInstance = undefined as unknown as MongoClient;
        await previous.close().catch(() => undefined);
    }

    const { mongoClient, uri, clientOptions } = options as Partial<ReadyClientOptions & UriOptions>;
    if (mongoClient !== undefined) {
        if (clientOptions !== undefined) {
            throw new Error("init(): 'clientOptions' cannot change a ready 'mongoClient'. Set them where you create the client.");
        }
        if (uri !== undefined) {
            throw new Error("init(): give either 'uri' or 'mongoClient', not both.");
        }
        refuseUnacknowledgedWrites(mongoClient);
        mongoClientInstance = mongoClient;
    } else if (uri !== undefined) {
        const client = new MongoClient(uri, clientOptions);
        refuseUnacknowledgedWrites(client);
        try {
            await client.connect();
        } catch (err) {
            // The app never gets this client, so nobody else can close it.
            await client.close().catch(() => undefined);
            throw err;
        }
        mongoClientInstance = client;
        clientIsSelfCreated = true;
    } else {
        throw new Error("init(): 'uri' or 'mongoClient' is required.");
    }
}
