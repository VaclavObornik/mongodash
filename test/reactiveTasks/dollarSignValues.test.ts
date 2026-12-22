import { Collection, Document } from 'mongodb';
import { prefixFilterKeys } from '../../src/prefixFilterKeys';
import { getNewInstance, waitUntil } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

describe('prefixFilterKeys', () => {
    it('leaves the content of $literal alone', () => {
        const filter = { $expr: { $and: [{ $eq: ['$currency', { $literal: '$usd' }] }, { $in: ['$unit', { $literal: ['$a', { b: '$c' }] }] }] } };

        expect(prefixFilterKeys(filter, 'fullDocument')).toEqual({
            $expr: {
                $and: [{ $eq: ['$fullDocument.currency', { $literal: '$usd' }] }, { $in: ['$fullDocument.unit', { $literal: ['$a', { b: '$c' }] }] }],
            },
        });
    });
});

describe('Reactive tasks - values that start with "$"', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let source: Collection<Document & { _id: string }>;
    let tasks: Collection;
    let errors: Error[];

    beforeEach(async () => {
        errors = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
        mongodash = instance.mongodash;
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        source = mongodash.getCollection('dollars') as any;
        tasks = mongodash.getCollection('dollars_tasks');
    });
    afterEach(() => instance.cleanUpInstance());

    const waitForStatus = (status: string) => waitUntil(() => tasks.findOne({ status }), { intervalMs: 10, message: status });

    it.each([
        ['$10 is missing', '$10 is missing'],
        ['$.a is not valid', '$.a is not valid'],
        ['$$ROOT', '$$ROOT'],
        ['$$x is bad', '$$x is bad'],
        ['$', '$'],
        ['', 'Unknown error'],
    ])('stores the handler error %j and ends the task', async (message, stored) => {
        await mongodash.reactiveTask({
            task: 'failing',
            collection: 'dollars',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 2 },
            handler: async () => {
                throw new Error(message);
            },
        });
        await source.insertOne({ _id: 'doc' });
        await mongodash.startReactiveTasks();

        const record = await waitForStatus('failed');

        expect(record).toMatchObject({ lastError: stored, attempts: 2 });
        expect(record.executionHistory).toEqual([
            { at: expect.any(Date), status: 'failed', durationMs: expect.any(Number), error: stored },
            { at: expect.any(Date), status: 'failed', durationMs: expect.any(Number), error: stored },
        ]);
        expect(errors.map((error) => error.message)).toEqual([message, message]);
    });

    describe.each([
        ['the whole document', undefined],
        ['some fields', { price: 1, 'nested.text': 1 }],
    ])('when the task watches %s', (_, watchProjection) => {
        it.each([
            ['a price', { price: '$10' }],
            ['the name of another field', { price: '$_id' }],
            ['an invalid path', { price: '$.a is not valid', nested: { text: '$$x is bad' } }],
            ['a value in an array', { price: ['$10', { text: '$_id' }] }],
            ['a field name with a dot', { price: { 'a.b': 1 } }],
        ])('gives the handler a document with %s', async (__, content) => {
            const documents: Document[] = [];
            await mongodash.reactiveTask({
                task: 'reading',
                collection: 'dollars',
                debounce: 0,
                watchProjection,
                retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 1 },
                handler: async (context) => {
                    documents.push(await context.getDocument());
                },
            });
            await source.insertOne({ _id: 'doc', ...content });
            await mongodash.startReactiveTasks();

            await waitUntil(() => tasks.findOne({ status: { $in: ['completed', 'failed'] } }), { intervalMs: 10 });

            expect(errors).toEqual([]);
            expect(documents).toEqual([{ _id: 'doc', ...content }]);
        });
    });

    it('sees changes that match a filter with $literal', async () => {
        await mongodash.reactiveTask({
            task: 'filtered',
            collection: 'dollars',
            debounce: 0,
            filter: { $eq: ['$currency', { $literal: '$usd' }] } as Document,
            handler: async () => {},
        });
        const { waitUntilPlanned } = await createPlanningProbe(mongodash);
        await mongodash.startReactiveTasks();

        await source.insertMany([
            { _id: 'match', currency: '$usd' },
            { _id: 'other', currency: 'usd' },
        ]);
        await waitUntilPlanned();

        expect(await tasks.distinct('sourceDocId')).toEqual(['match']);
    });
});
