import { noop } from 'lodash';
import { BSONRegExp, Document } from 'mongodb';
import * as sinon from 'sinon';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('Reactive Task Worker Context', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ onInfo: noop });
    }, 10000);

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    it('reads the document in the session that the handler gives to getDocument()', async () => {
        const { mongodash } = instance;
        const collection = mongodash.getCollection<any>('sessionTask');
        const documents: Document[] = [];
        await mongodash.reactiveTask({
            collection,
            task: 'sessionTask',
            debounce: 0,
            watchProjection: { status: 1 },
            handler: async ({ docId, getDocument }) => {
                const document = await mongodash.withTransaction(async (session) => {
                    await collection.updateOne({ _id: docId }, { $set: { note: 'written in the transaction' } }, { session });
                    return getDocument({ session });
                });
                documents.push(document);
            },
        });
        await mongodash.startReactiveTasks();

        const document = { _id: 'watched', status: 'pending' };
        await collection.insertOne(document);
        await waitUntil(() => documents.length > 0, { message: 'the task ran' });

        expect(documents).toEqual([{ ...document, note: 'written in the transaction' }]);
    });

    it('runs the task of a document with a regular expression that JavaScript does not know, and the tasks after it', async () => {
        const { mongodash } = instance;
        const watched = new Map<unknown, unknown>();
        await mongodash.reactiveTask({
            task: 'rule',
            collection: 'rules',
            debounce: 0,
            handler: async ({ docId, watchedValues, getDocument }) => {
                await getDocument({ bsonRegExp: true });
                watched.set(docId, watchedValues);
            },
        });
        await mongodash.startReactiveTasks();
        const known = { _id: 'known', pattern: /^acme/ };

        await mongodash.getCollection<any>('rules').insertMany([{ _id: 'unknown', pattern: new BSONRegExp('(?i)^acme') }, known]);

        await waitUntil(() => watched.size === 2);
        expect(watched.get('unknown')).toEqual({ _id: 'unknown', pattern: expect.objectContaining({ pattern: '(?i)^acme' }) });
        expect(watched.get('known')).toEqual(known);
    });

    it('gives the handler the watched values of a dotted path as nested objects', async () => {
        const collection = instance.mongodash.getCollection<any>('dottedPathTask');
        const runs: Document[] = [];
        await instance.mongodash.reactiveTask({
            collection,
            task: 'dottedPathTask',
            debounce: 0,
            watchProjection: { 'meta.version': 1 },
            handler: async ({ watchedValues, getDocument }) => {
                runs.push({ watchedValues, document: await getDocument() });
            },
        });
        await instance.mongodash.startReactiveTasks();

        const document = { _id: 'watched', meta: { version: 1, other: 'ignore' } };
        await collection.insertOne(document);
        await waitUntil(() => runs.length > 0, { message: 'the task ran' });

        expect(runs).toEqual([{ watchedValues: { meta: { version: 1 } }, document }]);
    });

    it('ends the task without a failure when getDocument() finds that the filter does not match any more', async () => {
        const collection = instance.mongodash.getCollection('changedStatusTask');
        const documents: Document[] = [];
        await instance.mongodash.reactiveTask({
            collection,
            task: 'changedStatusTask',
            filter: { status: 'pending' },
            debounce: 0,
            handler: async ({ docId, getDocument }) => {
                await collection.updateOne({ _id: docId }, { $set: { status: 'processed' } });
                documents.push(await getDocument());
            },
        });
        await instance.mongodash.startReactiveTasks();

        await collection.insertOne({ status: 'pending' });
        const tasks = instance.mongodash.getCollection('changedStatusTask_tasks');
        const task = await waitUntil(() => tasks.findOne({ status: 'completed' }), { message: 'the task was completed' });

        expect(documents).toEqual([]);
        expect(task.executionHistory.map((run: Document) => run.status)).not.toContain('failed');
    });

    it.each<[string, Document, Document]>([
        ['version', { version: 1 }, { version: 2 }],
        ['meta.version', { meta: { version: 1 } }, { meta: { version: 2 } }],
    ])('refuses a document whose watched value %s changed, and gives it to the next run', async (path, before, after) => {
        const collection = instance.mongodash.getCollection<any>('changedVersionTask');
        const _id = 'watched';
        const runs: Document[] = [];
        await instance.mongodash.reactiveTask({
            collection,
            task: 'changedVersionTask',
            watchProjection: { [path]: 1 },
            debounce: 0,
            handler: async ({ watchedValues, getDocument }) => {
                await collection.updateOne({ _id }, { $set: after });
                runs.push({ watchedValues, document: await getDocument() });
            },
        });
        await instance.mongodash.startReactiveTasks();

        await collection.insertOne({ _id, ...before });
        await waitUntil(() => runs.length > 0, { message: 'a run got the document' });
        const tasks = instance.mongodash.getCollection('changedVersionTask_tasks');
        const task = await waitUntil(() => tasks.findOne({ status: 'completed' }), { message: 'the task was completed' });

        expect(runs).toEqual([{ watchedValues: after, document: { _id, ...after } }]);
        expect(task.executionHistory.map((run: Document) => run.status)).not.toContain('failed');
    });

    it('reports the error of a failed task to onError as it was thrown', async () => {
        const error = new Error('Intentional failure');
        const onError = sinon.spy();
        instance.setOnError(onError);
        const collection = instance.mongodash.getCollection('failingTask');
        await instance.mongodash.reactiveTask({
            collection,
            task: 'failingTask',
            debounce: 0,
            retryPolicy: { type: 'linear', interval: '10ms', maxAttempts: 1 },
            handler: async () => {
                throw error;
            },
        });
        await instance.mongodash.startReactiveTasks();

        await collection.insertOne({});
        await waitUntil(() => onError.called, { message: 'onError was called' });

        expect(onError.firstCall.args[0]).toBe(error);
    });
});
