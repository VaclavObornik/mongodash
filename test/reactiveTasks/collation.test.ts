import { range } from 'lodash';
import { Collection, Document } from 'mongodb';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('Reactive Tasks - a collection with a default collation', () => {
    jest.setTimeout(60000);

    let instance: ReturnType<typeof getNewInstance>;
    let source: Collection<Document & { _id: string }>;
    let tasks: Collection;
    let errors: string[];
    let infos: string[];
    let handled: string[];
    let rejected: string[];
    let changeBeforeRun: (id: string) => Promise<unknown>;

    beforeEach(async () => {
        errors = [];
        infos = [];
        handled = [];
        rejected = [];
        changeBeforeRun = async () => undefined;
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, onInfo: ({ message }) => infos.push(message) });
        instance.mongodash._scheduler.updateInternalOptions({ minBatchIntervalMs: 10, lockHeartbeatMs: 100, minPollMs: 10, maxPollMs: 50, jitterMs: 1 });
        await instance.mongodash
            .getMongoClient()
            .db()
            .createCollection('people', { collation: { locale: 'en', strength: 2 } });
        source = instance.mongodash.getCollection('people') as any;
        tasks = instance.mongodash.getCollection('people_tasks');
    });
    afterEach(() => instance.cleanUpInstance());

    const register = (task: string, filter: Document) =>
        instance.mongodash.reactiveTask({
            task,
            collection: 'people',
            debounce: 0,
            filter,
            watchProjection: { version: 1 },
            cleanupPolicy: { deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching', keepFor: 0 },
            handler: async ({ docId, getDocument }) => {
                await changeBeforeRun(String(docId));
                await getDocument().catch((error) => {
                    rejected.push(`${task} ${docId}`);
                    throw error;
                });
                handled.push(`${task} ${docId}`);
            },
        });
    const waitForRun = (...runs: string[]) =>
        waitUntil(() => runs.every((run) => handled.includes(run)), { timeoutMs: 20000, message: `${runs} were handled, not only ${handled}` });

    it('compares text byte by byte in every place', async () => {
        expect((await source.find({ name: 'anna' }).toArray()).length).toBe(0);
        await source.insertMany([
            { _id: 'old small', name: 'anna' },
            { _id: 'old big', name: 'ANNA' },
        ]);
        expect((await source.find({ name: 'anna' }).toArray()).length).toBe(2);
        await register('is', { name: 'anna' });
        await register('isNot', { name: { $ne: 'anna' } });
        await instance.mongodash.startReactiveTasks();
        await waitForRun('is old small', 'isNot old big');

        await source.insertMany([
            { _id: 'new small', name: 'anna' },
            { _id: 'new big', name: 'ANNA' },
        ]);
        await waitForRun('is new small', 'isNot new big');

        changeBeforeRun = (id) => source.updateOne({ _id: id }, { $set: { name: 'ANNA' } });
        await source.insertOne({ _id: 'changing', name: 'anna' });
        await waitUntil(() => rejected.includes('is changing'), { timeoutMs: 20000, message: 'the changed document was refused' });
        await waitForRun('isNot changing');

        await waitUntil(async () => (await tasks.countDocuments({ status: { $ne: 'completed' } })) === 0, { message: 'every run has ended' });
        await instance.mongodash.stopReactiveTasks();
        await instance.mongodash
            .getCollection<Document & { _id: string }>('_mongodash_globals')
            .updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { lastCleanupAt: new Date(0) } });
        await instance.mongodash.startReactiveTasks();
        await waitUntil(async () => !(await tasks.findOne({ sourceDocId: 'changing', task: 'is' })), { timeoutMs: 20000, message: 'the cleanup removed it' });

        const records = (await tasks.find().toArray()).map(({ task, sourceDocId }) => `${task} ${sourceDocId}`).sort();
        expect(records).toEqual(['is new small', 'is old small', 'isNot changing', 'isNot new big', 'isNot old big']);
        expect(handled.sort()).toEqual(records);
        expect(errors).toEqual([]);
    });

    it('removes the records of the exact ids in a few queries that use the index of the collection', async () => {
        const ids = range(2500).map((index) => `Person ${index}`);
        await source.insertMany(ids.slice(0, 1200).map((_id) => ({ _id })));
        await source.insertOne({ _id: 'PERSON 2000' });
        const { ReactiveTaskRepository } = require('../../src/reactiveTasks/ReactiveTaskRepository');
        const repository = new ReactiveTaskRepository(tasks);
        const old = new Date(0);
        await tasks.insertMany([...ids, 'PERSON 2000'].map((sourceDocId) => ({ task: 'is', sourceDocId, createdAt: old, updatedAt: old })));
        const aggregate = jest.spyOn(source, 'aggregate');

        await repository.deleteOrphanedTasks('is', source, {}, { deleteWhen: 'sourceDocumentDeleted', keepForMs: 0 }, () => false, [...ids, 'PERSON 2000']);

        expect((await tasks.distinct('sourceDocId')).sort()).toEqual([...ids.slice(0, 1200), 'PERSON 2000'].sort());
        // Three batches, and a second check of the two that have orphans.
        expect(aggregate).toHaveBeenCalledTimes(5);
        const [pipeline, options] = aggregate.mock.calls[0];
        const explanation = JSON.stringify(await source.aggregate(pipeline, options).explain('queryPlanner'));
        expect(explanation).toContain('IXSCAN');
        expect(explanation).not.toContain('COLLSCAN');
    });

    it('scans after a change of the filter that matters only byte by byte', async () => {
        const start = async (filter: Document) => {
            await register('is', filter);
            await instance.mongodash.startReactiveTasks();
        };
        await source.insertOne({ _id: 'doc', name: 'ANNA' });
        await start({ name: 'anna' });
        await waitUntil(() => infos.includes('Reconciliation complete.'), { timeoutMs: 20000, message: 'the scan is complete' });
        expect(await tasks.countDocuments()).toBe(0);
        await instance.cleanUpInstance();

        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined }, true);
        source = instance.mongodash.getCollection('people') as any;
        await start({ name: 'ANNA' });

        await waitForRun('is doc');
        expect(errors).toEqual([]);
    });
});
