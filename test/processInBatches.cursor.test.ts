import { Collection } from 'mongodb';
import * as sinon from 'sinon';
import { getNewInstance, waitUntil } from './testHelpers';

describe('processInBatches - closing the cursor', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let processInBatches: typeof instance.mongodash.processInBatches;
    let collection: Collection<{ _id: number }>;

    beforeAll(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false });
        processInBatches = instance.mongodash.processInBatches;
        collection = instance.mongodash.getCollection<{ _id: number }>('cursorTests');
        // More than the 101 documents of the first server batch, so an unfinished cursor stays open on the server.
        await collection.insertMany(Array.from({ length: 500 }, (_, _id) => ({ _id })));
    });
    afterEach(() => sinon.restore());
    afterAll(() => instance.cleanUpInstance());

    const queries: [string, any][] = [
        ['a filter', {}],
        ['a pipeline', [{ $match: {} }]],
    ];
    const getId = ({ _id }: { _id: number }) => _id;
    const failure = new Error('batch failed');
    const failBatch = async () => {
        throw failure;
    };

    async function expectNoOpenCursor() {
        const admin = instance.mongodash.getMongoClient().db('admin');
        const pipeline = [{ $currentOp: { idleCursors: true } }, { $match: { type: 'idleCursor', ns: collection.namespace } }];
        await waitUntil(async () => (await admin.aggregate(pipeline).toArray()).length === 0, { message: 'no cursor is open' });
    }

    describe.each(queries)('with %s', (_, query) => {
        it('leaves nothing open on the server when a batch fails', async () => {
            for (let i = 0; i < 10; i++) {
                await expect(processInBatches(collection, query, getId, failBatch, { batchSize: 10 })).rejects.toBe(failure);
            }

            await expectNoOpenCursor();
        });

        it('leaves nothing open on the server when shouldStop ends the loop', async () => {
            for (let i = 0; i < 10; i++) {
                let processed = 0;
                const countDocument = (document: { _id: number }) => {
                    processed++;
                    return getId(document);
                };
                const result = await processInBatches(collection, query, countDocument, async () => {}, { shouldStop: () => processed >= 5 });
                expect(result).toEqual({ processedDocuments: 5, operationsPerformed: 5 });
            }

            await expectNoOpenCursor();
        });
    });

    describe('when closing fails', () => {
        beforeEach(() => {
            const find = collection.find.bind(collection);
            sinon.stub(collection, 'find').callsFake((...args: any[]) => {
                const cursor = (find as any)(...args);
                const close = cursor.close.bind(cursor);
                sinon.stub(cursor, 'close').callsFake(async () => {
                    await close();
                    throw new Error('close failed');
                });
                return cursor;
            });
        });

        it('throws the original error', async () => {
            await expect(processInBatches(collection, {}, getId, failBatch, { batchSize: 10 })).rejects.toBe(failure);
        });

        it('returns the result of a finished run', async () => {
            await expect(processInBatches(collection, {}, getId, async () => {})).resolves.toEqual({ processedDocuments: 500, operationsPerformed: 500 });
        });
    });
});
