import { Document } from 'mongodb';
import { getNewInstance, Instance } from '../testHelpers';

describe('Reactive tasks - statistics of the records', () => {
    const EARLY = new Date('2026-01-01');
    const LATE = new Date('2026-02-01');
    let instance: Instance;
    let pipelines: Document[][];

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, monitoring: { enabled: false }, clientOptions: { monitorCommands: true } });
        const { mongodash } = instance;
        for (const task of ['a', 'b']) await mongodash.reactiveTask({ task, collection: 'orders', handler: async () => undefined });
        await mongodash.getCollection('orders_tasks').insertMany([
            { sourceDocId: 1, task: 'a', status: 'pending', lastError: 'it failed', dueAt: LATE },
            { sourceDocId: 2, task: 'a', status: 'pending', lastError: null, dueAt: EARLY },
            { sourceDocId: 3, task: 'a', status: 'failed', lastError: '', dueAt: new Date(0) },
            { sourceDocId: 4, task: 'b', status: 'completed', lastError: null, dueAt: new Date(0) },
            { sourceDocId: 5, task: 'b', status: 'pending' },
        ]);
        pipelines = [];
        mongodash.getMongoClient().on('commandStarted', ({ command }) => {
            if (command.aggregate === 'orders_tasks') pipelines.push(command.pipeline);
        });
    });
    afterEach(() => instance.cleanUpInstance());

    const getManager = () => instance.mongodash._scheduler.getTaskManager();
    const countsOf = (statuses: { _id: unknown; count: number }[]) => Object.fromEntries(statuses.map(({ _id, count }) => [_id, count]));

    it('counts the states and the errors of every task', async () => {
        const { a, b } = await getManager().getAllTaskStats();

        expect([countsOf(a.statuses), a.errorCount]).toEqual([{ pending: 2, failed: 1 }, 2]);
        expect([countsOf(b.statuses), b.errorCount]).toEqual([{ pending: 1, completed: 1 }, 0]);
    });

    it('counts the states and the errors of all tasks together', async () => {
        const { statuses, errorCount } = await getManager().getTaskStats({});

        expect([countsOf(statuses), errorCount]).toEqual([{ pending: 3, failed: 1, completed: 1 }, 2]);
    });

    it('finds the oldest due time of the waiting records of every task', async () => {
        const [{ repository }] = instance.mongodash._scheduler.getRegistry().getAllEntries();

        const { globalLag } = await repository.getStatistics({}, { groupByTask: true, includeGlobalLag: true });

        expect(new Map(globalLag!.map(({ _id, minScheduledAt }) => [_id, minScheduledAt]))).toEqual(
            new Map([
                ['a', EARLY],
                ['b', null],
            ]),
        );
    });

    it('does not let the server keep the records in its memory', async () => {
        await getManager().getAllTaskStats();
        await getManager().getTaskStats({});

        expect(pipelines.map((stages) => stages.map((stage) => Object.keys(stage)[0]))).toEqual([
            ['$match', '$group'],
            ['$match', '$group'],
        ]);
    });
});
