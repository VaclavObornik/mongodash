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

    describe.each([
        ['a query', {}],
        ['a pipeline', [{ $sort: { _id: 1 } }]],
    ])('%s', (_name, query) => {
        it.each([
            [1000, 1000, 3],
            [1, 100, DOCUMENTS],
            [500, 500, 5],
            [500.5, 501, 5],
            [5000, 1000, 1],
            [NaN, 1000, 1],
        ])('with a batchSize of %p is read in replies of %p documents and calls executeBatch %p times', async (batchSize, replySize, batches) => {
            const ids: number[] = [];
            const saveBatch = jest.fn(async (batch: number[]) => void ids.push(...batch));

            await instance.mongodash.processInBatches(collection, query, ({ _id }) => _id, saveBatch, { batchSize });

            // MongoDB can end with an empty reply.
            const expectedReplies = Array.from({ length: Math.ceil(DOCUMENTS / replySize) }, (_, i) => Math.min(replySize, DOCUMENTS - i * replySize));
            expect(replies.filter((size) => size > 0)).toEqual(expectedReplies);
            expect(saveBatch).toHaveBeenCalledTimes(batches);
            expect(ids.sort((a, b) => a - b)).toEqual(Array.from({ length: DOCUMENTS }, (_, i) => i));
        });
    });
});
