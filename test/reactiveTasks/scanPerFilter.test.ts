import { range } from 'lodash';
import { Collection, Document } from 'mongodb';
import { createSandbox, SinonSpy } from 'sinon';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

const FILTERS: Record<string, Document | undefined> = {
    small: { n: { $lt: 10 } },
    even: { even: true },
    evenToo: { even: true },
    everything: undefined,
    fewFields: { $jsonSchema: { maxProperties: 3 } },
    manyFields: { $nor: [{ $jsonSchema: { maxProperties: 3 } }] },
    manyFieldsAndIndex: { $nor: [{ $jsonSchema: { maxProperties: 3 } }], n: { $gte: 0 } },
    expression: { n: { $gt: 0 }, $expr: { $gt: [{ $divide: [10, '$n'] }, 1] } },
    onlyExpression: { $expr: { $eq: ['$n', 3] } },
};
const DOCUMENTS = range(40).map((n) => ({ _id: n, n, even: n % 2 === 0, ...(n % 5 ? {} : { more: 1 }) }));

describe('Reconciliation of tasks with different filters on one collection', () => {
    jest.setTimeout(60000);

    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let source: Collection<Document & { _id: number }>;
    let tasks: Collection;
    let aggregate: SinonSpy;
    let errors: string[];
    let infos: string[];

    beforeEach(async () => {
        await init(false);
        await source.insertMany(DOCUMENTS);
    });
    afterEach(async () => {
        sandbox.restore();
        await instance.cleanUpInstance();
    });

    async function init(skipClean: boolean) {
        errors = [];
        infos = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency: 0, onInfo: ({ message }) => infos.push(message) }, skipClean);
        instance.mongodash._scheduler.updateInternalOptions({ batchSize: 5, lockHeartbeatMs: 100 } as any);
        source = instance.mongodash.getCollection('items') as any;
        tasks = instance.mongodash.getCollection('items_tasks');
        await source.createIndex({ n: 1 });
        const cleanupPolicy = { deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching', keepFor: 0 } as const;
        for (const [task, filter] of Object.entries(FILTERS)) {
            await instance.mongodash.reactiveTask({ task, collection: 'items', filter, cleanupPolicy, handler: async () => {} });
        }
        aggregate = sandbox.spy(source, 'aggregate');
    }

    const getScans = () => aggregate.args.map(([pipeline]) => pipeline as Document[]).filter((pipeline) => pipeline.some((stage) => stage.$sort));
    const waitUntilComplete = () => waitUntil(() => infos.includes('Reconciliation complete.'), { timeoutMs: 30000, message: 'the scan is complete' });

    async function expectEverythingPlanned() {
        for (const [task, filter] of Object.entries(FILTERS)) {
            const expected = (await source.find(filter ?? {}).toArray()).map(({ _id }) => _id).sort();
            expect((await tasks.find({ task }).toArray()).map(({ sourceDocId }) => sourceDocId).sort()).toEqual(expected);
            expect(expected.length).toBeGreaterThan(0);
        }
        const { reconciliation, reconciliationState } = (await instance.mongodash
            .getCollection<Document & { _id: string }>('_mongodash_globals')
            .findOne({ _id: PLANNER_STATE_DOC_ID }))!;
        expect(Object.keys(reconciliation).sort()).toEqual(Object.keys(FILTERS).sort());
        expect(reconciliationState).toEqual({});
    }

    it('scans for each filter on its own', async () => {
        await instance.mongodash.startReactiveTasks();
        await waitUntilComplete();

        await expectEverythingPlanned();
        const filters = getScans().map((pipeline) => pipeline.filter((stage) => stage.$match).map((stage) => stage.$match));
        expect(filters).toEqual([
            [FILTERS.small],
            [FILTERS.even],
            [],
            [{}, FILTERS.fewFields],
            [{}, FILTERS.manyFields],
            [{ n: { $gte: 0 } }, FILTERS.manyFieldsAndIndex],
            [{ n: { $gt: 0 } }, { $and: [{ $nor: [{ $nor: [{ $and: [{ n: { $gt: 0 } }] }] }] }, { $expr: FILTERS.expression!.$expr }] }],
            [FILTERS.onlyExpression],
        ]);
        expect(errors).toEqual([]);
    });

    it('continues an interrupted scan where it stopped, and does not repeat the finished ones', async () => {
        const { ReactiveTaskOps } = require('../../src/reactiveTasks/ReactiveTaskOps');
        const plan = ReactiveTaskOps.prototype.executePlanningPipeline;
        let batchesOfEven = 0;
        const interruption = new Promise<void>((resolve) => {
            sandbox.stub(ReactiveTaskOps.prototype, 'executePlanningPipeline').callsFake(async function (this: unknown, ...args: any[]) {
                if (args[2].allowedTaskNames.has('even') && ++batchesOfEven === 3) {
                    resolve(instance.mongodash.stopReactiveTasks());
                    return { refusedDocuments: [], unfinishedTasks: [], unreadableIds: [] };
                }
                return plan.apply(this, args);
            });
        });
        await instance.mongodash.startReactiveTasks();
        await interruption;
        await instance.cleanUpInstance();
        sandbox.restore();
        expect(infos).not.toContain('Reconciliation complete.');

        await init(true);
        await instance.mongodash.startReactiveTasks();
        await waitUntilComplete();

        await expectEverythingPlanned();
        const [firstScan, ...otherScans] = getScans();
        expect(firstScan.slice(0, 2)).toEqual([{ $match: { $expr: { $gt: ['$_id', { $literal: 18 }] } } }, { $match: FILTERS.even }]);
        expect(otherScans).toHaveLength(6);
        expect(errors).toEqual([]);
    });

    it('starts from the beginning for a task that was added after the interruption', async () => {
        await instance.mongodash.startReactiveTasks();
        await waitUntilComplete();
        await instance.cleanUpInstance();
        sandbox.restore();
        await init(true);
        const globals = instance.mongodash.getCollection<Document & { _id: string }>('_mongodash_globals');
        await tasks.deleteMany({ task: { $in: ['even', 'evenToo'] } });
        await globals.updateOne(
            { _id: PLANNER_STATE_DOC_ID },
            {
                $unset: { 'reconciliation.even': '', 'reconciliation.evenToo': '' },
                $set: { 'reconciliationState.even': { lastId: 18, updatedAt: new Date() } },
            },
        );

        await instance.mongodash.startReactiveTasks();
        await waitUntilComplete();

        await expectEverythingPlanned();
    });

    it('goes on with the other filters when the scan of one fails', async () => {
        const original = source.aggregate.bind(source);
        aggregate.restore();
        // After the first failure, the scan reads all the ids instead.
        let isSecondTry = false;
        aggregate = sandbox.stub(source, 'aggregate').callsFake(((pipeline: Document[], ...rest: []) => {
            const isFailing = !infos.includes('repaired') && pipeline.some((stage) => stage.$sort) && (isSecondTry || pipeline[0].$match?.even);
            isSecondTry = isFailing && !isSecondTry;
            if (isFailing) throw new Error('scan failed');
            return original(pipeline, ...rest);
        }) as any);
        await instance.mongodash.startReactiveTasks();
        expect(await tasks.countDocuments({ task: 'manyFields' })).toBeGreaterThan(0);
        expect(await tasks.countDocuments({ task: 'even' })).toBe(0);

        infos.push('repaired');
        await waitUntilComplete();

        await expectEverythingPlanned();
        expect(errors).toEqual(['scan failed']);
    });
});
