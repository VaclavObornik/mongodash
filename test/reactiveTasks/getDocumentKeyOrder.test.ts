import { BSONRegExp, Collection, Document } from 'mongodb';
import { ReactiveTask } from '../../src';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('Reactive tasks - documents that JavaScript cannot send back as they are stored', () => {
    jest.setTimeout(30_000);

    let instance: ReturnType<typeof getNewInstance>;
    let source: Collection<Document & { _id: number }>;
    let tasks: Collection;
    let calls: number;
    let read: Document[];

    beforeEach(async () => {
        calls = 0;
        read = [];
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
        const { mongodash } = instance;
        source = mongodash.getCollection('items') as any;
        tasks = mongodash.getCollection('items_tasks');
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10 });
    });
    afterEach(() => instance.cleanUpInstance());

    async function start(options: Partial<ReactiveTask<Document>> = {}, beforeRead: () => Promise<unknown> = async () => undefined, readOptions?: Document) {
        await instance.mongodash.reactiveTask({
            task: 'task',
            collection: 'items',
            debounce: 0,
            handler: async ({ getDocument }) => {
                calls++;
                await beforeRead();
                read.push(await getDocument(readOptions));
            },
            ...options,
        });
        await instance.mongodash.startReactiveTasks();
    }
    const waitUntilCompleted = () =>
        waitUntil(async () => calls > 0 && (await tasks.findOne({ status: 'completed' })), { timeoutMs: 20_000, message: 'the task is completed' });
    const VOTES = new Map([
        ['105', 1],
        ['23', 1],
    ]) as unknown;

    it.each<[string, Partial<ReactiveTask<Document>>, Document, Document | undefined]>([
        ['with number-like keys in another order', {}, { votes: VOTES }, undefined],
        ['with such keys in a watched field', { watchProjection: { votes: 1 } }, { votes: VOTES, other: 1 }, undefined],
        ['with such keys deep inside an array', {}, { list: [{ votes: VOTES }] }, undefined],
        ['with a filter that matches', { filter: { active: true } }, { votes: VOTES, active: true }, undefined],
        ['with a pattern that JavaScript does not have', {}, { pattern: new BSONRegExp('a b', 'x') }, undefined],
        ['with own options of the read', {}, { votes: VOTES, active: true }, { projection: { active: 1 } }],
        ['with fields that have the names used while it is read', {}, { document: 1, tasks: [], currentValues: 2, _mongodashTask: 3 }, undefined],
        ['with options that only find() knows', {}, { votes: VOTES, list: [1, 2] }, { projection: { list: { $slice: 1 } } }],
    ])('gives the handler a document %s', async (_, options, fields, readOptions) => {
        await start(options, undefined, readOptions);

        await source.insertOne({ _id: 1, ...fields });
        await waitUntilCompleted();

        expect(read).toEqual([await source.findOne({ _id: 1 }, readOptions)]);
        expect((await tasks.findOne({}))!.lastObservedValues).not.toBeNull();
    });

    it('gives the handler a document that got a smaller number as its next key', async () => {
        await start();
        await source.insertOne({ _id: 1, votes: { 105: 1 } });
        await waitUntilCompleted();

        await source.updateOne({ _id: 1 }, { $set: { 'votes.23': 1 } });
        await waitUntil(() => read.length === 2, { timeoutMs: 20_000, message: 'the change was handled' });

        expect(read[1].votes).toEqual({ 105: 1, 23: 1 });
    });

    it('reads and checks such a document on the same view of the data, whatever the handler asks for', async () => {
        const views: unknown[] = [];
        const aggregate = source.aggregate.bind(source) as any;
        source.aggregate = ((pipeline: Document[], options?: Document) => {
            if (JSON.stringify(pipeline).includes('$lookup')) views.push([options?.readPreference, options?.readConcern]);
            return aggregate(pipeline, options);
        }) as any;
        await start({}, undefined, { readPreference: 'secondaryPreferred', readConcern: 'majority' });

        await source.insertOne({ _id: 1, votes: VOTES });
        await waitUntilCompleted();

        expect(read).toHaveLength(1);
        expect(views).toEqual([['primary', { level: 'local' }]]);
    });

    it('gives the handler no version that is newer than the task', async () => {
        const beforeRead = async () => {
            if (calls > 1) return;
            await source.updateOne({ _id: 1 }, { $set: { version: 2 } });
            await waitUntil(() => tasks.findOne({ status: 'processing_dirty' }), { timeoutMs: 20_000, message: 'the change was planned' });
        };
        await start({ watchProjection: { votes: 1, version: 1 } }, beforeRead);

        await source.insertOne({ _id: 1, votes: VOTES, version: 1 });
        await waitUntil(() => read.length > 0, { timeoutMs: 20_000, message: 'the document was read' });

        expect(read.map(({ version }) => version)).toEqual([2]);
        expect(calls).toBe(2);
    });

    it('gives the handler no newer version, also when it was planned in the same millisecond', async () => {
        const beforeRead = async () => {
            if (calls > 1) return;
            await tasks.updateOne({}, { $set: { status: 'processing_dirty', lastObservedValues: { version: 2 } } });
            await source.updateOne({ _id: 1 }, { $set: { version: 2 } });
        };
        await start({ watchProjection: { version: 1 } }, beforeRead);

        await source.insertOne({ _id: 1, version: 1 });
        await waitUntilCompleted();

        expect(read.map(({ version }) => version)).toEqual([2]);
        expect(calls).toBe(2);
    });

    it.each<[string, Document]>([
        ['has left the filter', { active: false }],
        ['has other watched values', { version: 2 }],
    ])('does not give the handler such a document when it %s', async (_, change) => {
        const beforeRead = () => (calls === 1 ? source.updateOne({ _id: 1 }, { $set: change }) : Promise.resolve());
        await start({ filter: { active: true }, watchProjection: { votes: 1, version: 1 } }, beforeRead);

        await source.insertOne({ _id: 1, votes: VOTES, active: true, version: 1 });
        await waitUntilCompleted();
        await waitUntil(async () => (await tasks.countDocuments({ status: 'completed' })) === 1 && (change.version ? read.length > 0 : true), {
            timeoutMs: 20_000,
            message: 'the last run ended',
        });

        expect(read.map(({ version }) => version)).toEqual(change.version ? [2] : []);
    });
});
