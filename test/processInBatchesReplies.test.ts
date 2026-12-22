import { Collection } from 'mongodb';
import { getNewInstance } from './testHelpers';

const DOCUMENTS = 2500;

describe('processInBatches - size of the server replies', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let collection: Collection<any>;
    let replies: number[];

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, clientOptions: { monitorCommands: true } });
        collection = instance.mongodash.getCollection('replies');
        await collection.insertMany(Array.from({ length: DOCUMENTS }, (_, i) => ({ _id: i })));
        replies = [];
        instance.mongodash.getMongoClient().on('commandSucceeded', ({ commandName, reply }: any) => {
            if (['find', 'aggregate', 'getMore'].includes(commandName)) {
                replies.push((reply.cursor.firstBatch ?? reply.cursor.nextBatch).length);
            }
        });
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    it.each([
        ['a query', {}, 1000],
        ['a pipeline', [{ $sort: { _id: 1 } }], 1000],
        ['a query with small batches', {}, 1],
        ['a query with large batches', {}, 5000],
    ])('loads %s in replies of at most 1000 documents', async (_name, query, batchSize) => {
        const ids: number[] = [];
        const sizes: number[] = [];

        await instance.mongodash.processInBatches(
            collection,
            query,
            ({ _id }) => _id,
            async (batch: number[]) => {
                sizes.push(batch.length);
                ids.push(...batch);
            },
            { batchSize },
        );

        expect(Math.max(...replies)).toBeLessThanOrEqual(1000);
        expect(replies.length).toBeLessThanOrEqual(5);
        expect(ids.sort((a, b) => a - b)).toEqual(Array.from({ length: DOCUMENTS }, (_, i) => i));
        expect(Math.max(...sizes)).toBe(Math.min(batchSize, DOCUMENTS));
    });
});
