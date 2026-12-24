import { AggregateOptions, Timestamp } from 'mongodb';
import { getMongoClient } from '../getMongoClient';

/** The cluster time of the newest write of the primary. `command()` does not follow the read preference of the client. */
export async function getOperationTime(options: object = {}): Promise<Timestamp | undefined> {
    return (await getMongoClient().db().command({ hello: 1 }, options)).operationTime;
}

/**
 * Runs an operation that sees every write up to `time`. The primary commits its writes in any order,
 * so an ordinary read right after the answer with this time can miss an earlier write.
 */
export async function readAfter(time: Timestamp, operation: (options: AggregateOptions) => Promise<unknown>): Promise<void> {
    await getMongoClient().withSession(async (session) => {
        session.advanceOperationTime(time);
        // The driver writes the time into this object, which would otherwise be the one that all reads of the collection share.
        await operation({ session, readConcern: { level: 'local' } });
    });
}
