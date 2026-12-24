import { range } from 'lodash';
import { Collection, Document } from 'mongodb';
import { createSandbox, SinonSpy } from 'sinon';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('Planning of many tasks on one collection', () => {
    jest.setTimeout(60000);

    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let source: Collection<Document & { _id: any }>;
    let tasks: Collection;
    let errors: string[];
    let infos: string[];

    beforeEach(async () => {
        errors = [];
        infos = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency: 0, onInfo: ({ message }) => infos.push(message) });
        mongodash = instance.mongodash;
        mongodash._scheduler.updateInternalOptions({ minBatchIntervalMs: 10, lockHeartbeatMs: 100 });
        source = mongodash.getCollection('items') as any;
        tasks = mongodash.getCollection('items_tasks');
    });
    afterEach(async () => {
        sandbox.restore();
        await instance.cleanUpInstance();
    });

    const register = (count: number, createFilter: (index: number) => Document) =>
        Promise.all(
            range(count).map((index) =>
                mongodash.reactiveTask({ task: `task${index}`, collection: 'items', debounce: 0, filter: createFilter(index), handler: async () => {} }),
            ),
        );
    const start = async () => {
        await mongodash.startReactiveTasks();
        await waitUntil(() => infos.includes('Reconciliation complete.'), { timeoutMs: 30000, message: 'the startup scan is complete' });
    };
    const isPlanning = (pipeline: Document[]) => pipeline.some((stage) => stage.$merge);
    const getPlannings = (aggregate: SinonSpy) => aggregate.args.map(([pipeline]) => pipeline as Document[]).filter(isPlanning);
    const countFilters = (pipeline: Document[]) => 1 + pipeline.filter((stage) => stage.$unionWith).length;
    const getRecords = async () => (await tasks.find().toArray()).map(({ task, sourceDocId }) => `${task} ${sourceDocId}`).sort();

    it.each([
        [1, [1]],
        [10, [10]],
        [11, [10, 1]],
        [41, [10, 10, 10, 10, 1]],
        [100, Array(10).fill(10)],
    ])('plans %i tasks with their own filters, at most 10 filters in one pipeline', async (count, expectedFilters) => {
        await register(count, (index) => ({ n: index }));
        await start();
        const aggregate = sandbox.spy(source, 'aggregate');

        await source.insertMany(range(count + 1).map((n) => ({ _id: n, n })));

        const expectedRecords = range(count).map((index) => `task${index} ${index}`);
        await waitUntil(async () => (await getRecords()).length >= count, { timeoutMs: 30000, message: 'all tasks are planned' });
        expect(await getRecords()).toEqual(expectedRecords.sort());
        expect(errors).toEqual([]);
        for (let i = 0; i < getPlannings(aggregate).length; i += expectedFilters.length) {
            const batch = getPlannings(aggregate).slice(i, i + expectedFilters.length);
            expect(batch.map(countFilters)).toEqual(expectedFilters);
        }
    });

    it('evaluates a filter that many tasks share only once', async () => {
        await register(25, (index) => (index % 2 ? { status: 'paid', n: { $gt: 1 } } : {}));
        await start();
        const aggregate = sandbox.spy(source, 'aggregate');
        await source.insertMany([{ _id: 1, status: 'paid', n: 2 }, { _id: 2 }]);

        await waitUntil(async () => (await tasks.countDocuments()) === 25 + 13, { timeoutMs: 30000, message: 'all tasks are planned' });
        expect(new Set(getPlannings(aggregate).map(countFilters))).toEqual(new Set([2]));
        expect(await tasks.countDocuments({ sourceDocId: 1 })).toBe(25);
        expect(errors).toEqual([]);
    });

    it('splits a batch whose ids do not fit into one command', async () => {
        await register(3, (index) => ({ n: { $gte: index } }));
        await source.insertMany(range(60).map((index) => ({ _id: `${index} ${'x'.repeat(100000)}`, n: index })));
        const aggregate = sandbox.spy(source, 'aggregate');
        await start();

        expect(getPlannings(aggregate).length).toBeGreaterThan(1);
        expect(await tasks.countDocuments()).toBe(60 + 59 + 58);
        expect(errors).toEqual([]);
    });

    it('replays the whole batch when some of its pipelines fail', async () => {
        await register(51, (index) => ({ n: { $gte: index } }));
        await start();
        const token = async () =>
            (await mongodash.getCollection('_mongodash_globals').findOne({ _id: '_mongodash_planner_state' } as any))?.streamState?.resumeToken;
        await waitUntil(token, { message: 'a resume token is stored' });

        let failures = 0;
        const originalAggregate = source.aggregate.bind(source);
        const aggregate = sandbox.stub(source, 'aggregate').callsFake(((pipeline: Document[], ...rest: []) => {
            if (isPlanning(pipeline) && /"task[123]?5"/.test(JSON.stringify(pipeline))) {
                failures += 1;
                throw new Error('the pipeline failed');
            }
            return originalAggregate(pipeline, ...rest);
        }) as any);
        await source.insertOne({ _id: 'doc', n: 100 });

        await waitUntil(() => failures > 4, { timeoutMs: 30000, message: 'the batch was replayed' });
        const planned = await tasks.distinct('task', { sourceDocId: 'doc' });
        expect(planned.sort()).toEqual(range(40, 51).map((index) => `task${index}`));

        const scans = aggregate.args.filter(([pipeline]) => (pipeline as Document[]).some((stage) => stage.$sort));
        expect(scans).toEqual([]);

        const lateToken = await token();
        aggregate.restore();
        await waitUntil(async () => (await tasks.countDocuments({ sourceDocId: 'doc' })) === 51, { timeoutMs: 30000, message: 'every task is planned' });
        await waitUntil(async () => JSON.stringify(await token()) !== JSON.stringify(lateToken), { timeoutMs: 30000, message: 'the token moves again' });
    });
});
