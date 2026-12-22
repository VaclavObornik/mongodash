import { Collection } from 'mongodb';
import { getNewInstance, Instance } from './testHelpers';

describe('processInBatches - unusual batch sizes', () => {
    let instance: Instance;
    let collection: Collection<{ _id: number }>;

    beforeAll(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false });
        collection = instance.mongodash.getCollection('batches');
        await collection.insertMany([1, 2, 3, 4, 5].map((_id) => ({ _id })));
    });

    afterAll(() => instance.cleanUpInstance());

    async function getBatches(batchSize: unknown, transform: (doc: { _id: number }) => number | number[] | null): Promise<number[][]> {
        const batches: number[][] = [];
        const saveBatch = async (batch: number[]) => void batches.push(batch);
        await instance.mongodash.processInBatches(collection, [{ $sort: { _id: 1 } }], transform, saveBatch, { batchSize: batchSize as number });
        return batches;
    }

    it.each([[0], [-1], [null]])('batchSize %p never passes an empty batch', async (batchSize) => {
        expect(await getBatches(batchSize, ({ _id }) => (_id % 2 ? _id : null))).toEqual([[1], [3], [5]]);
        expect(await getBatches(batchSize, ({ _id }) => (_id === 3 ? [30, 31] : []))).toEqual([[30, 31]]);
    });

    it.each([[NaN], [Infinity]])('batchSize %p collects everything in one batch', async (batchSize) => {
        expect(await getBatches(batchSize, ({ _id }) => _id)).toEqual([[1, 2, 3, 4, 5]]);
    });
});
