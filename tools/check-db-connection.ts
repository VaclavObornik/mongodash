import { MongoClient } from 'mongodb';
import { getConnectionString } from './testingDatabase';

const WAIT_MS = 30_000;

export default async () => {
    const uri = getConnectionString();
    console.log(`Checking database connection at: ${uri} (waiting up to ${WAIT_MS / 1000} s)`);
    // The driver keeps retrying until this timeout expires.
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: WAIT_MS });
    try {
        await client.connect();
        await client.db('admin').command({ ping: 1 });
        console.log('Database connection successful.');
    } catch (err) {
        console.error(`Could not connect to MongoDB (waited up to ${WAIT_MS / 1000} s). Is it running, and does MONGODB_URI point to it?`);
        console.error('Error:', (err as Error).message);
        throw err; // Throwing error will cause Jest to fail fast
    } finally {
        await client.close();
    }
};
