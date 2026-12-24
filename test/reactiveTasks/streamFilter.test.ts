import { Collection } from 'mongodb';
import { createSandbox } from 'sinon';
import { getNewInstance, waitUntil } from '../testHelpers';

jest.setTimeout(30_000);

const SOURCE = 'streamFilter';
const NEEDS_TAGS = { $expr: { $gt: [{ $size: '$tags' }, 0] } };

describe('Reactive Tasks - filters that need a field, on events without the document', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let source: Collection<any>;
    let tasks: Collection<any>;
    let handled: string[];
    let errors: Error[];
    let openedStreams: () => number;

    beforeEach(async () => {
        instance = getNewInstance();
        handled = [];
        errors = [];
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        instance.mongodash._scheduler.updateInternalOptions({
            lockHeartbeatMs: 200,
            minPollMs: 10,
            maxPollMs: 50,
            jitterMs: 1,
            minBatchIntervalMs: 10,
            batchIntervalMs: 20,
        });
        source = instance.mongodash.getCollection(SOURCE);
        tasks = instance.mongodash.getCollection(`${SOURCE}_tasks`);
        const watch = sandbox.spy(Object.getPrototypeOf(instance.mongodash.getMongoClient().db()), 'watch');
        openedStreams = () => watch.callCount;
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
        sandbox.restore();
    });

    const register = (deleteWhen: 'sourceDocumentDeleted' | 'never') =>
        instance.mongodash.reactiveTask({
            collection: SOURCE,
            task: 'streamFilterTask',
            filter: NEEDS_TAGS,
            debounce: 0,
            cleanupPolicy: { deleteWhen, keepFor: 0 },
            handler: async ({ docId }) => {
                handled.push(String(docId));
            },
        });
    const waitForRecord = (id: string) => waitUntil(() => tasks.findOne({ sourceDocId: id, status: 'completed' }), { message: `${id} was handled` });

    it('goes on after a delete, and still cleans up', async () => {
        await register('sourceDocumentDeleted');
        await instance.mongodash.startReactiveTasks();
        await source.insertOne({ _id: 'first', tags: ['a'] });
        await waitForRecord('first');

        await source.deleteOne({ _id: 'first' });
        await source.insertOne({ _id: 'second', tags: ['a'] });
        await waitForRecord('second');

        await waitUntil(async () => !(await tasks.findOne({ sourceDocId: 'first' })), { message: 'the record of the deleted document was removed' });
        expect(handled).toEqual(['first', 'second']);
        expect(openedStreams()).toBe(1);
        expect(errors).toEqual([]);
    });

    it('keeps the records when the cleanup policy says so', async () => {
        await register('never');
        await instance.mongodash.startReactiveTasks();
        await source.insertOne({ _id: 'first', tags: ['a'] });
        await waitForRecord('first');

        await source.deleteOne({ _id: 'first' });
        await source.insertOne({ _id: 'second', tags: ['a'] });
        await waitForRecord('second');

        expect(await tasks.findOne({ sourceDocId: 'first' })).not.toBeNull();
        expect(openedStreams()).toBe(1);
        expect(errors).toEqual([]);
    });

    it('goes on after an update of a document that is already gone', async () => {
        await register('sourceDocumentDeleted');
        await instance.mongodash.startReactiveTasks();
        await source.insertOne({ _id: 'first', tags: ['a'] });
        await waitForRecord('first');
        await instance.mongodash.stopReactiveTasks();
        await source.updateOne({ _id: 'first' }, { $set: { tags: ['a', 'b'] } });
        await source.deleteOne({ _id: 'first' });
        await source.insertOne({ _id: 'second', tags: ['a'] });
        await source.replaceOne({ _id: 'second' }, { tags: ['b'] });

        await instance.mongodash.startReactiveTasks();

        await waitForRecord('second');
        await waitUntil(async () => !(await tasks.findOne({ sourceDocId: 'first' })), { message: 'the record of the deleted document was removed' });
        expect(openedStreams()).toBe(2);
        expect(errors).toEqual([]);
    });

    it('goes on after documents without the field in other collections, a drop and a rename', async () => {
        const db = instance.mongodash.getMongoClient().db();
        await register('sourceDocumentDeleted');
        await instance.mongodash.reactiveTask({
            collection: 'streamFilterOther',
            task: 'otherTask',
            debounce: 0,
            handler: async ({ docId }) => {
                handled.push(String(docId));
            },
        });
        await instance.mongodash.startReactiveTasks();

        await db.collection<any>('streamFilterOther').insertOne({ _id: 'other' });
        await db.collection('streamFilterUnwatched').insertOne({});
        await db.collection('streamFilterUnwatched').rename('streamFilterRenamed');
        await db.collection('streamFilterRenamed').drop();
        await source.insertOne({ _id: 'first', tags: ['a'] });

        await waitForRecord('first');
        await waitUntil(() => handled.includes('other'));
        expect(openedStreams()).toBe(1);
        expect(errors).toEqual([]);
    });

    describe('when the stream fails on a filter', () => {
        const STOPPED = 'The change stream keeps failing';

        beforeEach(async () => {
            await register('sourceDocumentDeleted');
            await instance.mongodash.reactiveTask({
                collection: 'streamFilterOther',
                task: 'otherTask',
                filter: { tags: { $size: 1 }, $expr: { $eq: ['$status', 'active'] } },
                handler: async () => undefined,
            });
        });

        it('names the task that uses the failed operator', async () => {
            await instance.mongodash.startReactiveTasks();

            await source.insertOne({ _id: 'without tags' });

            await waitUntil(() => errors.length > 0, { timeoutMs: 15000, message: 'the failure was reported' });
            expect(errors[0].message).toContain(STOPPED);
            expect(errors[0].message).toContain('$size');
            expect(errors[0].message).toContain('(used in the filter of: streamFilterTask)');
        });

        it('names the cause again after a restart of the process', async () => {
            const start = async (current: typeof instance) => {
                current.setOnError((error) => errors.push(error));
                current.mongodash._scheduler.updateInternalOptions({ lockHeartbeatMs: 200 });
                await current.mongodash.startReactiveTasks();
                await waitUntil(() => errors.length > 0, { timeoutMs: 15000, message: 'the failure was reported' });
                expect(errors[0].message).toMatch(/keeps failing.*\$in requires an array.*used in the filter of: needsArrayTask/);
                await current.cleanUpInstance();
            };
            const registerInTask = (current: typeof instance) =>
                current.mongodash.reactiveTask({
                    collection: 'streamFilterIn',
                    task: 'needsArrayTask',
                    filter: { $expr: { $in: ['a', '$tags'] } },
                    handler: async () => undefined,
                });
            await registerInTask(instance);
            await instance.mongodash.startReactiveTasks();
            await instance.mongodash.getCollection<any>('streamFilterIn').insertOne({ _id: 'without tags' });
            await start(instance);

            errors = [];
            instance = getNewInstance();
            await instance.initInstance({ runCronTasks: false, onInfo: () => undefined }, true);
            await registerInTask(instance);
            await start(instance);
        });

        it('blames no task for a message with the whole pipeline', async () => {
            const stream = instance.mongodash.getMongoClient().db().watch();
            await stream.close();
            const message =
                'not authorized to execute command { pipeline: [ { $changeStream: {} }, { $match: { $expr: { $gt: [ { $size: "$tags" }, 0 ] } } } ] }';
            sandbox.stub(Object.getPrototypeOf(stream), 'next').rejects(Object.assign(new Error(message), { code: 13 }));

            await instance.mongodash.startReactiveTasks();

            await waitUntil(() => errors.length > 0, { timeoutMs: 15000, message: 'the failure was reported' });
            expect(errors[0].message).toContain(STOPPED);
            expect(errors[0].message).not.toContain('used in the filter of');
        });
    });
});
