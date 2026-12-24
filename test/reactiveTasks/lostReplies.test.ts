import { noop } from 'lodash';
import { Document, ObjectId } from 'mongodb';
import { ReactiveTaskHandler } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';
import { FaultyProxy } from '../testHelpersProxy';

jest.mock('../../src/mongoCompatibility', () => ({
    ...jest.requireActual('../../src/mongoCompatibility'),
    replyWithin: () => ({ socketTimeoutMS: 1000 }),
}));
jest.setTimeout(20_000);

type Handler = ReactiveTaskHandler<Document>;

describe('Reactive tasks - replies that never come', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let proxy: FaultyProxy;
    let errors: Error[];

    beforeEach(async () => {
        errors = [];
        proxy = new FaultyProxy();
        const uri = await proxy.start();
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ uri, runCronTasks: false, reactiveTaskConcurrency: 1, onInfo: noop });
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
    });
    afterEach(async () => {
        await instance.cleanUpInstance();
        proxy.stop();
    });

    const request = (command: string, collection: string, content: string) => (data: Buffer) =>
        [`\x02${command}\0`, `\0${collection}\0`, content].every((text) => data.includes(text));
    const deferOnce = (): Handler => {
        let isDeferred = false;
        return async ({ deferCurrent }) => {
            if (!isDeferred) deferCurrent(0);
            isDeferred = true;
        };
    };

    it.each<[string, (data: Buffer) => boolean, Handler?, Document?]>([
        ['a claim', request('findAndModify', 'orders_tasks', 'attempts')],
        ['getDocument()', request('aggregate', 'orders', 'currentValues'), async ({ getDocument }) => void (await getDocument())],
        [
            'getDocument() with an option of find()',
            request('find', 'orders', '_id'),
            async ({ getDocument }) => void (await getDocument({ showRecordId: true })),
        ],
        ['the outcome of a run', request('update', 'orders_tasks', 'lastFinalizedAt')],
        ['a deferral', request('update', 'orders_tasks', 'nextRunAtByServer'), deferOnce()],
        ['the entry of a lost run', request('update', 'orders_tasks', 'did not finish'), undefined, { status: 'processing', attempts: 1 }],
        ['a question about the leader', request('find', '_mongodash_globals', 'yieldedRuns'), undefined, { triggerSignature: 'other' }],
    ])('do not hold the worker after %s', async (_, isLost, handler = async () => undefined, record) => {
        const source = mongodash.getCollection<{ _id: string }>('orders');
        const tasks = mongodash.getCollection('orders_tasks');
        await mongodash.reactiveTask({ task: 'pay', collection: 'orders', debounce: 0, handler });
        await mongodash.startReactiveTasks();
        const silenced = proxy.silenceNext(isLost);

        if (record) {
            const past = new Date(0);
            const planned = { task: 'pay', sourceDocId: 'first', status: 'pending', attempts: 0, nextRunAt: past, dueAt: past, updatedAt: past };
            await tasks.insertOne({ _id: new ObjectId(), ...planned, ...record });
        } else {
            await source.insertOne({ _id: 'first' });
        }
        await silenced;
        await source.insertOne({ _id: 'second' });

        await waitUntil(async () => (await tasks.countDocuments({ status: 'completed' })) === 2, { timeoutMs: 8000 });
        expect(errors).toEqual([]);
    });

    it('do not hold stopReactiveTasks() after the outcome of a run', async () => {
        await mongodash.reactiveTask({ task: 'pay', collection: 'orders', debounce: 0, handler: async () => undefined });
        await mongodash.startReactiveTasks();
        const silenced = proxy.silenceNext(request('update', 'orders_tasks', 'lastFinalizedAt'));
        await mongodash.getCollection<{ _id: string }>('orders').insertOne({ _id: 'first' });
        await silenced;

        await mongodash.stopReactiveTasks();

        expect(await mongodash.getCollection('orders_tasks').findOne()).toMatchObject({ status: 'completed', attempts: 1 });
    });

    describe('for a list, a count or a retry', () => {
        const COUNT = 1500;

        beforeEach(async () => {
            await mongodash.reactiveTask({ task: 'pay', collection: 'orders', handler: async () => undefined });
            const records = Array.from({ length: COUNT }, (_, sourceDocId) => ({ task: 'pay', sourceDocId, status: 'completed', nextRunAt: null }));
            await mongodash.getCollection('orders_tasks').insertMany(records);
        });

        it('do not hold getReactiveTasks()', async () => {
            for (const part of ['__mongodashBlank', '$group']) {
                const silenced = proxy.silenceNext(request('aggregate', 'orders_tasks', part));

                expect(await mongodash.getReactiveTasks({}, { limit: 1 })).toMatchObject({ items: [{ task: 'pay' }], total: COUNT });
                await silenced;
            }
        });

        it('do not hold countReactiveTasks()', async () => {
            const silenced = proxy.silenceNext(request('aggregate', 'orders_tasks', '$group'));

            expect(await mongodash.countReactiveTasks({})).toBe(COUNT);
            await silenced;
        });

        it('are asked for only once by getReactiveTasks(), also with a high limit', async () => {
            proxy.cutEvery('getMore');

            const { items } = await mongodash.getReactiveTasks({}, { limit: 1200 });

            expect(items).toHaveLength(1200);
        });

        it.each<[string, Document]>([
            ['of a task', { task: 'pay' }],
            ['by a condition on the documents', { sourceDocFilter: { isPaid: true } }],
        ])('end a retry %s with an error, and the next call reaches all tasks', async (_, query) => {
            const documents = Array.from({ length: COUNT }, (_, _id) => ({ _id, isPaid: true }));
            await mongodash.getCollection<{ _id: number }>('orders').insertMany(documents);
            let writes = 0;
            const silenced = proxy.silenceNext((data) => request('update', 'orders_tasks', 'dueAt')(data) && ++writes === 2);

            await expect(mongodash.retryReactiveTasks(query)).rejects.toThrow(/timed out/);
            await silenced;

            expect(await mongodash.countReactiveTasks({ status: 'pending' })).toBe(1000);
            expect(await mongodash.retryReactiveTasks(query)).toEqual({ modifiedCount: COUNT });
            expect(await mongodash.countReactiveTasks({ status: 'pending' })).toBe(COUNT);
        });
    });
});
