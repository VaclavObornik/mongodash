import { Document } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('reactiveTasks - getDocument() of a document with values that look like a path', () => {
    const documents = [
        { _id: 'field', price: '$usd', usd: 5 },
        { _id: 'number', price: '$5.00' },
        { _id: 'lone', price: '$' },
        { _id: 'variable', price: '$$NOW' },
        { _id: 'nested', price: { text: '$', list: ['$usd', '$a..b'] } },
        { _id: 'plain', price: '5.00' },
    ];

    let instance: ReturnType<typeof getNewInstance>;
    let errors: string[];

    beforeEach(async () => {
        errors = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
        require('../../src/testing').configureForTesting();
    });
    afterEach(() => instance.cleanUpInstance());

    it.each<[string, Document | undefined, Document | undefined]>([
        ['watches the whole document', undefined, undefined],
        ['has a watchProjection', undefined, { price: 1 }],
        ['has a filter with $literal', { $expr: { $ne: ['$price', { $literal: '$usd' }] } }, undefined],
    ])('works when the task %s', async (_name, filter, watchProjection) => {
        const matching = documents.filter(({ _id }) => !filter || _id !== 'field');
        const processed: Document[] = [];
        await instance.mongodash.reactiveTask({
            task: 'reading',
            collection: 'prices',
            filter,
            watchProjection,
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 1 },
            handler: async ({ getDocument }) => {
                processed.push(await getDocument());
            },
        });
        await instance.mongodash.getCollection<any>('prices').insertMany(documents);
        await instance.mongodash.startReactiveTasks();

        const tasks = instance.mongodash.getCollection('prices_tasks');
        await waitUntil(async () => (await tasks.countDocuments({ status: { $in: ['completed', 'failed'] } })) === matching.length, {
            message: 'all tasks ended',
        });

        expect(errors).toEqual([]);
        expect(processed.sort((a, b) => a._id.localeCompare(b._id))).toEqual([...matching].sort((a, b) => a._id.localeCompare(b._id)));
    });
});
