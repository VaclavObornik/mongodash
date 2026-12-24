import { range } from 'lodash';
import { BSONRegExp, Collection, Document, FindOptions, Long } from 'mongodb';
import { createSandbox } from 'sinon';
import { selectByIds } from '../../src/reactiveTasks/queryFilter';
import { readDocument } from '../../src/reactiveTasks/readDocument';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('getDocument', () => {
    jest.setTimeout(30000);

    const FILTER: Document = { a: 1, 'list.k': 2, $expr: { $lt: [{ $divide: [10, '$n'] }, 40] } };
    const DOCUMENT = {
        _id: 'good',
        a: 1,
        n: 1,
        big: Long.fromString('9007199254740993'),
        pattern: new BSONRegExp('x', 's'),
        reference: { $ref: 'users', $id: 5 },
        list: [{ k: 1 }, { k: 2, name: 'B' }, { k: 3 }],
        nested: { x: 1, y: [1, 2, 3] },
    };

    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let source: Collection<Document & { _id: string }>;
    let errors: string[];

    beforeEach(async () => {
        errors = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
        source = instance.mongodash.getCollection('items') as any;
        await source.createIndex({ a: 1 });
        // The expression fails on it.
        await source.insertMany([{ _id: 'bad', a: 1, n: 0, list: [{ k: 2 }] }, { ...DOCUMENT }]);
    });
    afterEach(async () => {
        sandbox.restore();
        await instance.cleanUpInstance();
    });

    const read = (options?: FindOptions, id = 'good') => readDocument(source as unknown as Collection<Document>, id, selectByIds([id], FILTER), options);

    it.each<[string, FindOptions]>([
        ['no option', {}],
        ['an empty projection', { projection: {} }],
        ['fields', { projection: { a: 1, 'nested.x': true } }],
        ['fields without the _id', { projection: { a: 1, _id: 0 } }],
        ['excluded fields', { projection: { list: 0, nested: { y: 0 } } }],
        ['computed fields', { projection: { a: 1, sum: { $add: ['$a', '$n'] }, first: { $arrayElemAt: ['$list.k', 0] } } }],
        ['the first items of a list', { projection: { list: { $slice: 1 } } }],
        ['the last items of a nested list', { projection: { 'nested.y': { $slice: -2 } } }],
        ['the items that match a condition', { projection: { list: { $elemMatch: { k: { $gt: 2 } } } } }],
        ['raw values', { promoteValues: false, bsonRegExp: true }],
        ['raw values and a projection of find()', { promoteValues: false, bsonRegExp: true, projection: { list: { $slice: 1 } } }],
        ['a collation and variables', { collation: { locale: 'en', strength: 2 }, let: { x: 1 }, projection: { isEqual: { $eq: ['$$x', 1] } } }],
        ['options that make no sense for one document', { sort: { a: 1 }, limit: 5, batchSize: 1 }],
        ['a hint, a comment and a time limit', { hint: '_id_', comment: 'reading', maxTimeMS: 10000 }],
        ['showRecordId', { showRecordId: true, projection: { a: 1 } }],
    ])('reads the same as findOne() with %s', async (_, options) => {
        expect(await read(options)).toEqual(await source.findOne({ _id: 'good' }, options));
        expect(await read(options, 'bad').catch((error) => error.message)).toMatch(/divide by zero/);
        expect(await read(options, 'missing')).toBeUndefined();
    });

    it('sees the writes of the transaction', async () => {
        const session = instance.mongodash.getMongoClient().startSession();
        try {
            session.startTransaction();
            await source.updateOne({ _id: 'good' }, { $set: { n: 2 } }, { session });
            expect(await read({ session, projection: { n: 1 } })).toEqual({ _id: 'good', n: 2 });
            expect(await read({ session, projection: { n: 1, list: { $slice: 1 } } })).toEqual({ _id: 'good', n: 2, list: [{ k: 1 }] });
            expect(await read({ projection: { n: 1 } })).toEqual({ _id: 'good', n: 1 });
        } finally {
            await session.abortTransaction();
            await session.endSession();
        }
    });

    it('reads the version that a snapshot session sees', async () => {
        const session = instance.mongodash.getMongoClient().startSession({ snapshot: true });
        try {
            await source.findOne({}, { session });
            await source.updateOne({ _id: 'good' }, { $set: { n: 2 } });
            expect(await read({ session, projection: { n: 1 } })).toEqual({ _id: 'good', n: 1 });
            expect(await read({ session, projection: { n: 1, list: { $slice: 1 } } })).toEqual({ _id: 'good', n: 1, list: [{ k: 1 }] });
        } finally {
            await session.endSession();
        }
    });

    it('gives no document that is changed just after the read', async () => {
        const { find } = source;
        const change = sandbox.stub(source, 'find').callsFake(((...args: Parameters<typeof find>) => {
            const cursor = find.apply(source, args);
            const toArray = cursor.toArray.bind(cursor);
            cursor.toArray = async () => {
                const documents = await toArray();
                await source.updateOne({ _id: 'good' }, { $set: { a: 2 } });
                return documents;
            };
            return cursor;
        }) as any);

        expect(await read({ projection: { list: { $slice: 1 } } })).toBeUndefined();
        expect(change.callCount).toBe(1);
    });

    it('reads the document first and then checks the same view of the data, whatever the handler asks for', async () => {
        const find = sandbox.spy(source, 'find');
        const aggregate = sandbox.spy(source, 'aggregate');

        await read({ readPreference: 'secondaryPreferred', readConcern: 'majority', projection: { list: { $slice: 1 } } });

        const readOptions = [find, aggregate].map(({ args }) => args.map(([, options]) => [options?.readPreference, options?.readConcern]));
        expect(readOptions).toEqual([[['primary', { level: 'local' }]], [['primary', { level: 'local' }]]]);
        expect(find.calledBefore(aggregate)).toBe(true);
    });

    it('refuses a collation under which another document has the same _id', async () => {
        await source.insertOne({ ...DOCUMENT, _id: 'GOOD' });

        await expect(read({ collation: { locale: 'en', strength: 2 } })).rejects.toThrow('They select 2 documents instead of one.');
    });

    it('says so when the options do not find the document', async () => {
        await expect(read({ min: { a: 5 }, hint: { a: 1 } })).rejects.toThrow('cannot be read with these options of getDocument()');
    });

    it('does not evaluate the filter on other documents, whatever the handler wants to read', async () => {
        const { mongodash } = instance;
        const handled: unknown[] = [];
        require('../../src/testing').configureForTesting();
        for (const [index, projection] of [undefined, { note: 1 }, { list: { $slice: 1 } }].entries()) {
            await mongodash.reactiveTask({
                task: `reading-${index}`,
                collection: 'items',
                filter: FILTER,
                watchProjection: { a: 1 },
                handler: async ({ docId, getDocument }) => {
                    await getDocument({ projection });
                    handled.push(docId);
                },
            });
        }
        await source.updateOne({ _id: 'bad' }, { $set: { n: 1 } });
        await source.insertMany(range(20).map((index) => ({ ...DOCUMENT, _id: `good ${index}` })));
        // Only now, so that planning has nothing to report.
        await mongodash.startReactiveTasks();
        await waitUntil(() => handled.length === 3 * 22, { timeoutMs: 20000, message: 'every document was handled' });
        await source.updateOne({ _id: 'bad' }, { $set: { n: 0, a: 2 } });
        handled.length = 0;
        await source.updateMany({ _id: /good/ }, { $set: { a: 1.5 } });
        await source.updateMany({ _id: /good/ }, { $set: { a: 1 } });
        await waitUntil(async () => (await mongodash.countReactiveTasks({ status: 'completed' })) === 3 * 22, { message: 'every run has ended' });

        expect(errors).toEqual([]);
    });

    it('gives a document of 9 MB to a task without a watchProjection', async () => {
        const { mongodash } = instance;
        const read: number[] = [];
        require('../../src/testing').configureForTesting();
        await mongodash.reactiveTask({
            task: 'reading',
            collection: 'large',
            debounce: 0,
            handler: async ({ getDocument }) => void read.push((await getDocument()).text.length),
        });
        await mongodash.startReactiveTasks();
        // MongoDB 7 reuses the plan of a smaller document, so this one has to be the first.
        await mongodash.getCollection('large').insertOne({ text: 'x'.repeat(9_000_000) });

        await waitUntil(() => read.length > 0 || errors.length > 0, { timeoutMs: 20_000 });

        expect(errors).toEqual([]);
        expect(read).toEqual([9_000_000]);
    });
});
