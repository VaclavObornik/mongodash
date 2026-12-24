import { Document } from 'mongodb';
import { ReactiveTask } from '../../src';
import { getNewInstance, waitUntil } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

describe('reactiveTasks - filters', () => {
    let instance: ReturnType<typeof getNewInstance>;
    beforeEach(() => {
        instance = getNewInstance();
    });
    afterEach(() => instance.cleanUpInstance());

    const startTask = async (options: Partial<ReactiveTask<Document>>) => {
        await instance.initInstance();
        const { mongodash } = instance;
        const collection = mongodash.getCollection<any>('filtered');
        const handled: unknown[] = [];
        await mongodash.reactiveTask({ collection, task: 'filtered', debounce: 0, handler: async ({ docId }) => void handled.push(docId), ...options });
        const { waitUntilSettled } = await createPlanningProbe(mongodash);
        await mongodash.startReactiveTasks();
        return { collection, handled, waitUntilSettled };
    };

    it.each<[string, Document, { matching: Document[]; others: Document[] }]>([
        [
            'conditions on fields and nested fields',
            { $and: [{ status: 'active' }, { 'meta.type': 'urgent' }] },
            {
                matching: [{ status: 'active', meta: { type: 'urgent' } }],
                others: [
                    { status: 'pending', meta: { type: 'urgent' } },
                    { status: 'active', meta: { type: 'normal' } },
                ],
            },
        ],
        [
            '$or and $and',
            { $or: [{ status: 'error' }, { $and: [{ status: 'warning' }, { severity: 'high' }] }] },
            { matching: [{ status: 'error' }, { status: 'warning', severity: 'high' }], others: [{ status: 'warning', severity: 'low' }] },
        ],
        [
            '$in and $elemMatch',
            { tags: { $in: ['urgent', 'critical'] }, history: { $elemMatch: { action: 'created', user: 'admin' } } },
            {
                matching: [
                    {
                        tags: ['info', 'urgent'],
                        history: [
                            { action: 'created', user: 'admin' },
                            { action: 'updated', user: 'user' },
                        ],
                    },
                ],
                others: [
                    { tags: ['info'], history: [{ action: 'created', user: 'admin' }] },
                    { tags: ['urgent'], history: [{ action: 'created', user: 'user' }] },
                ],
            },
        ],
        ['$expr', { $expr: { $gt: ['$end', '$start'] } }, { matching: [{ start: 100, end: 200 }], others: [{ start: 100, end: 50 }] }],
        [
            'a range and $ne',
            { score: { $gte: 50, $lt: 100 }, category: { $ne: 'archived' } },
            {
                matching: [{ score: 75, category: 'active' }],
                others: [
                    { score: 40, category: 'active' },
                    { score: 100, category: 'active' },
                    { score: 75, category: 'archived' },
                ],
            },
        ],
        ['$regex', { code: { $regex: '^ERR-\\d{3}$' } }, { matching: [{ code: 'ERR-123' }], others: [{ code: 'WARN-123' }, { code: 'ERR-12' }] }],
        ['a RegExp', { code: /^ERR/ }, { matching: [{ code: 'ERR-001' }], others: [{ code: 'WARN' }] }],
        [
            '$exists',
            { error: { $exists: true }, resolvedAt: { $exists: false } },
            { matching: [{ error: 'Something went wrong' }], others: [{ status: 'ok' }, { error: 'Fixed', resolvedAt: new Date() }] },
        ],
        ['$size', { tags: { $size: 2 } }, { matching: [{ tags: ['a', 'b'] }], others: [{ tags: ['a'] }, { tags: ['a', 'b', 'c'] }] }],
    ])('runs the task only for the documents that match %s', async (_, filter, { matching, others }) => {
        const { collection, handled, waitUntilSettled } = await startTask({ filter });
        const withIds = (kind: string, documents: Document[]) => documents.map((document, index) => ({ ...document, _id: `${kind} ${index}` }));
        const expected = withIds('matching', matching);

        await collection.insertMany([...withIds('other', others), ...expected]);
        await waitUntilSettled();

        expect(handled.sort()).toEqual(expected.map(({ _id }) => _id));
    });

    it('runs the task when an update makes a document match', async () => {
        const { collection, handled, waitUntilSettled } = await startTask({ filter: { $expr: { $gt: ['$end', '$start'] } } });

        await collection.insertOne({ _id: 1, start: 100, end: 50 });
        await waitUntilSettled();
        expect(handled).toEqual([]);

        await collection.updateOne({ _id: 1 }, { $set: { end: 150 } });
        await waitUntilSettled();
        expect(handled).toEqual([1]);
    });

    it('compares $$NOW with the current time, not with the time when the change stream was opened', async () => {
        const { collection, handled, waitUntilSettled } = await startTask({ filter: { $expr: { $lt: ['$deadline', '$$NOW'] } } });

        const { localTime } = await instance.mongodash.getMongoClient().db().command({ hello: 1 });
        await collection.insertMany([
            { _id: 'expired', deadline: localTime },
            { _id: 'open', deadline: new Date(localTime.getTime() + 60000) },
        ]);
        await waitUntilSettled();

        expect(handled).toEqual(['expired']);
    });

    it('runs the handler of a document that stopped matching meanwhile, and only getDocument() refuses it', async () => {
        const errors: string[] = [];
        const { collection } = await startTask({
            filter: { status: 'active' },
            debounce: 60000,
            handler: async ({ getDocument }) => {
                await getDocument().catch((error) => {
                    errors.push(error.name);
                    throw error;
                });
            },
        });
        const tasks = instance.mongodash.getCollection('filtered_tasks');

        await collection.insertOne({ status: 'active' });
        await waitUntil(() => tasks.findOne({ task: 'filtered' }), { message: 'the task was planned' });
        await collection.updateOne({}, { $set: { status: 'inactive' } });
        await instance.mongodash.retryReactiveTasks({ task: 'filtered' }); // ends the debounce
        await waitUntil(() => tasks.findOne({ status: 'completed' }), { message: 'the task was completed' });

        expect(errors).toEqual(['TaskConditionFailedError']);
    });
});
