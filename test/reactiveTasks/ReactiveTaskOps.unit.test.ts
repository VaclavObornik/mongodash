import { range } from 'lodash';
import { Document, Int32 } from 'mongodb';
import { calculateObjectSize } from '../../src/mongoCompatibility';
import { isDuplicateKeyError, ReactiveTaskOps } from '../../src/reactiveTasks/ReactiveTaskOps';
import { toStoredConfig } from '../../src/reactiveTasks/triggerSignature';

jest.mock('../../src/reactiveTasks/operationTime', () => ({
    getOperationTime: async () => new (jest.requireActual('mongodb').Timestamp)({ t: 1, i: 1 }),
    readAfter: (_time: unknown, operation: (options: object) => Promise<unknown>) => operation({}),
}));

// The shapes below mirror what MongoDB actually returns for a $merge collision
// on the planning index (verified against a live server): code 11000 plus
// keyPattern/keyValue, and an errmsg naming the index.
const PLANNING_KEY_PATTERN = { sourceDocId: 1, task: 1 };

describe('isDuplicateKeyError', () => {
    it('detects the planning-index duplicate-key race', () => {
        expect(isDuplicateKeyError({ code: 11000, keyPattern: PLANNING_KEY_PATTERN })).toBe(true);
        expect(isDuplicateKeyError({ code: 11001, keyPattern: PLANNING_KEY_PATTERN })).toBe(true);
    });

    it('detects it when the client reads numbers as objects', () => {
        expect(isDuplicateKeyError({ code: new Int32(11000), keyPattern: PLANNING_KEY_PATTERN })).toBe(true);
    });

    it('detects it when wrapped in writeErrors', () => {
        expect(isDuplicateKeyError({ writeErrors: [{ code: 11000, keyPattern: PLANNING_KEY_PATTERN }] })).toBe(true);
    });

    it('falls back to the error message when no keyPattern is present', () => {
        expect(
            isDuplicateKeyError({ code: 11000, errmsg: "E11000 duplicate key error ... index: sourceDocId_1_task_1 dup key: { sourceDocId: 1, task: 't' }" }),
        ).toBe(true);
    });

    // The important guard: a violation of some OTHER unique index is a real
    // error. Swallowing it would silently drop planning and advance the resume
    // token past documents that were never written.
    it('does NOT treat an unrelated unique-index violation as benign', () => {
        expect(isDuplicateKeyError({ code: 11000, keyPattern: { email: 1 } })).toBe(false);
        expect(isDuplicateKeyError({ code: 11000, keyPattern: { _id: 1 } })).toBe(false);
        expect(isDuplicateKeyError({ writeErrors: [{ code: 11000, keyPattern: { email: 1 } }] })).toBe(false);
        expect(isDuplicateKeyError({ code: 11000, errmsg: 'E11000 duplicate key error ... index: email_1' })).toBe(false);
    });

    it('returns false for non-duplicate / missing errors', () => {
        expect(isDuplicateKeyError(null)).toBe(false);
        expect(isDuplicateKeyError(undefined)).toBe(false);
        expect(isDuplicateKeyError({ code: 26 })).toBe(false);
        expect(isDuplicateKeyError(new Error('boom'))).toBe(false);
        expect(isDuplicateKeyError({ writeErrors: [{ code: 121 }] })).toBe(false);
    });
});

function makeEntry(aggregateImpl: (pipeline: Document[]) => { toArray: () => Promise<unknown[]> }, filters: Document[] = [{}]) {
    const createTask = (filter: Document, index: number) => ({
        task: `t${index + 1}`,
        filter,
        watchProjection: {},
        storedConfig: toStoredConfig({ filter }),
        debounceMs: 1000,
        retryStrategy: { policy: { resetRetriesOnDataChange: true } },
        tasksCollection: { collectionName: 'src_tasks' },
    });
    return {
        tasks: new Map(filters.map(createTask).map((task) => [task.task, task])),
        tasksCollection: { collectionName: 'src_tasks' },
        sourceCollection: { collectionName: 'src', aggregate: jest.fn(aggregateImpl) },
    };
}

describe('ReactiveTaskOps.executePlanningPipeline duplicate-key handling', () => {
    it('retries a duplicate-key race then reports tasks planned', async () => {
        let calls = 0;
        const entry = makeEntry(() => ({
            toArray: async () => {
                calls++;
                if (calls < 3) {
                    const err = new Error('E11000 duplicate key') as Error & { code: number; keyPattern: unknown };
                    err.code = 11000;
                    err.keyPattern = PLANNING_KEY_PATTERN;
                    throw err;
                }
                return [];
            },
        }));
        const onTaskPlanned = jest.fn();
        const ops = new ReactiveTaskOps({ getEntry: () => entry } as never, onTaskPlanned);

        await ops.executePlanningPipeline('src', [1, 2]);

        expect(calls).toBe(3); // two collisions then success
        expect(onTaskPlanned).toHaveBeenCalledTimes(1);
        expect(onTaskPlanned).toHaveBeenCalledWith('src_tasks', 1000);
    });

    it.each<[string, Error, number]>([
        ['a collision', Object.assign(new Error('E11000 duplicate key'), { code: 11000, keyPattern: PLANNING_KEY_PATTERN }), 0],
        ['a missing index', Object.assign(new Error('Cannot find index to verify that join fields will be unique'), { code: 51183 }), 1],
    ])('does not try again after %s when the planner was given up meanwhile', async (_, error, recreations) => {
        let isGivenUp = false;
        const recreateIndexes = jest.fn().mockResolvedValue(undefined);
        const toArray = async () => {
            isGivenUp = true;
            throw error;
        };
        const entry = { ...makeEntry(() => ({ toArray })), repository: { recreateIndexes } };
        const ops = new ReactiveTaskOps({ getEntry: () => entry } as never, jest.fn());

        await ops.executePlanningPipeline('src', [1], { shouldStop: () => isGivenUp });

        expect(entry.sourceCollection.aggregate).toHaveBeenCalledTimes(1);
        expect(recreateIndexes).toHaveBeenCalledTimes(recreations);
    });

    it('rethrows a non-duplicate-key error', async () => {
        const entry = makeEntry(() => ({
            toArray: async () => {
                throw new Error('some other failure');
            },
        }));
        const onTaskPlanned = jest.fn();
        const ops = new ReactiveTaskOps({ getEntry: () => entry } as never, onTaskPlanned);

        await expect(ops.executePlanningPipeline('src', [1])).rejects.toThrow('some other failure');
        expect(onTaskPlanned).not.toHaveBeenCalled();
    });

    it('fails the flush after persistent duplicate-key collisions (no silent loss)', async () => {
        const entry = makeEntry(() => ({
            toArray: async () => {
                const err = new Error('E11000 duplicate key') as Error & { code: number; keyPattern: unknown };
                err.code = 11000;
                err.keyPattern = PLANNING_KEY_PATTERN;
                throw err;
            },
        }));
        const onTaskPlanned = jest.fn();
        const ops = new ReactiveTaskOps({ getEntry: () => entry } as never, onTaskPlanned);

        // Throwing keeps the caller's resume token / checkpoint where it is, so
        // the batch is replayed rather than silently skipped.
        await expect(ops.executePlanningPipeline('src', [1])).rejects.toThrow(/duplicate key after 3 attempts/);
        expect(entry.sourceCollection.aggregate).toHaveBeenCalledTimes(3); // maxAttempts
        expect(onTaskPlanned).not.toHaveBeenCalled();
    });

    it('is a no-op when the collection has no registered entry', async () => {
        const onTaskPlanned = jest.fn();
        const ops = new ReactiveTaskOps({ getEntry: () => undefined } as never, onTaskPlanned);
        await expect(ops.executePlanningPipeline('missing', [1])).resolves.toEqual({ refusedDocuments: [], unfinishedTasks: [], unreadableIds: [] });
        expect(onTaskPlanned).not.toHaveBeenCalled();
    });
});

describe('ReactiveTaskOps.executePlanningPipeline with an error of the server', () => {
    const FILTERS = [{ n: 1 }, { n: 2 }, { n: 3 }];

    function run(ids: unknown[], getError: (filter: string, ids: unknown[], call: number) => object | undefined, isPatient = false) {
        let call = 0;
        const planned: Record<string, unknown[]> = {};
        const toArray = async (pipeline: Document[]) => {
            call += 1;
            const unions = pipeline.filter((stage) => stage.$unionWith).map((stage) => stage.$unionWith.pipeline);
            const branches = [pipeline, ...unions].map((branch) => ({ ids: branch[0].$match._id.$in as unknown[], filter: JSON.stringify(branch[2].$match) }));
            for (const branch of branches) {
                const error = getError(branch.filter, branch.ids, call);
                if (error) throw Object.assign(new Error('the server failed'), error);
            }
            branches.forEach((branch) => (planned[branch.filter] ??= []).push(...branch.ids));
            return [];
        };
        const entry = makeEntry((pipeline) => ({ toArray: () => toArray(pipeline) }), FILTERS);
        const planning = new ReactiveTaskOps({ getEntry: () => entry } as never, jest.fn()).executePlanningPipeline('src', ids, { isPatient });
        return { planning, planned, aggregate: entry.sourceCollection.aggregate };
    }
    const failsFor = (badIds: unknown[]) => (filter: string, ids: unknown[]) =>
        filter === '{"n":2}' && ids.some((id) => badIds.includes(id)) ? { code: 2 } : undefined;

    it.each([
        [1, [0]],
        [1000, [0, 499, 500, 999]],
        [1000, range(10)],
    ])('leaves out only the documents that the server refuses: %i documents, %j refused', async (count, badIds) => {
        const { planning, planned } = run(range(count), failsFor(badIds));

        const { refusedDocuments, unfinishedTasks } = await planning;

        expect(refusedDocuments.map(({ task, docId }) => [task, docId])).toEqual(badIds.map((id) => ['t2', id]));
        expect(refusedDocuments[0].error.message).toBe('the server failed');
        expect(unfinishedTasks).toEqual([]);
        expect(new Set(planned['{"n":2}'] ?? [])).toEqual(new Set(range(count).filter((id) => !badIds.includes(id))));
        expect(planned['{"n":1}']).toEqual(range(count));
        expect(planned['{"n":3}']).toEqual(range(count));
    });

    it('does not search long for the documents of a task that fails on many of them', async () => {
        const { planning, planned, aggregate } = run(range(1000), failsFor(range(0, 1000, 2)));

        expect(await planning).toEqual({ refusedDocuments: [], unfinishedTasks: [{ task: 't2', error: expect.any(Error) }], unreadableIds: [] });
        expect(planned['{"n":1}']).toEqual(range(1000));
        expect(aggregate.mock.calls.length).toBeLessThan(60);
    });

    it('finds all of them when it may take its time', async () => {
        const { planning, planned } = run(range(200), failsFor(range(0, 200, 2)), true);

        const { refusedDocuments, unfinishedTasks } = await planning;

        expect(refusedDocuments).toHaveLength(100);
        expect(unfinishedTasks).toEqual([]);
        expect(new Set(planned['{"n":2}'])).toEqual(new Set(range(1, 200, 2)));
    });

    it.each<[string, (filter: string, ids: unknown[], call: number) => object | undefined]>([
        ['refuses the task also without a document', (filter) => (filter === '{"n":2}' ? { code: 13 } : undefined)],
        ['refuses everything for a while', (_, __, call) => (call < 8 ? { code: 99999 } : undefined)],
    ])('leaves out no document when the server %s', async (_, getError) => {
        const { planning } = run([1], getError);

        const { refusedDocuments, unfinishedTasks } = await planning;

        expect(refusedDocuments).toEqual([]);
        expect(unfinishedTasks.length).toBeGreaterThan(0);
    });

    it('plans a document that the server refused only for a moment', async () => {
        let refusals = 0;
        const { planning, planned } = run([1], (filter, ids) => (filter === '{"n":2}' && ids.length > 0 && ++refusals <= 3 ? { code: 99999 } : undefined));

        const { refusedDocuments, unfinishedTasks } = await planning;

        expect([refusedDocuments, planned]).toEqual([[], { '{"n":1}': [1], '{"n":2}': [1], '{"n":3}': [1] }]);
        expect(unfinishedTasks).toEqual([]);
    });

    it.each([
        ...[6, 64, 91, 134, 175, 433, 449, 462, 473, 10107, 11600, 11601].map((code): [string, object] => [`the code ${code}`, { code }]),
        ['the label RetryableError', { code: 99999, errorLabels: ['RetryableError'] }],
        ['the label SystemOverloadedError', { code: 99999, errorLabels: ['Other', 'SystemOverloadedError'] }],
        ['the class MongoWriteConcernError', { name: 'MongoWriteConcernError', code: 100 }],
        ['no code', {}],
        ['a code that is a text', { code: 'ECONNRESET' }],
    ] as [string, object][])('rejects after a temporary error with %s, without other tries', async (_, error) => {
        const { planning, aggregate } = run([1], () => error);

        await expect(planning).rejects.toThrow('the server failed');
        expect(aggregate).toHaveBeenCalledTimes(1);
    });

    it('rejects when a temporary error interrupts the search for a document', async () => {
        let failures = 0;
        const { planning } = run(range(100), (filter) => (filter === '{"n":2}' ? { code: ++failures < 6 ? 2 : 11601 } : undefined));

        await expect(planning).rejects.toMatchObject({ code: 11601 });
    });
});

describe('ReactiveTaskOps.executePlanningPipeline with many tasks', () => {
    it.each<[string, Document[]]>([
        ['one filter', range(30).map(() => ({ n: 1 }))],
        ['a filter each', range(30).map((n) => ({ n }))],
    ])('gives $merge the same update for one task and for many with %s, because the server parses it for every record', async (_, filters) => {
        const getUpdates = async (usedFilters: Document[]) => {
            const entry = makeEntry(() => ({ toArray: async () => [] }), usedFilters);
            for (const task of entry.tasks.values()) Object.assign(task, { watchProjection: { a: 1, 'b.c': 1, 'b.d': 1 } });
            await new ReactiveTaskOps({ getEntry: () => entry } as never, jest.fn()).executePlanningPipeline('src', [1]);
            return entry.sourceCollection.aggregate.mock.calls.map(([pipeline]) => pipeline[pipeline.length - 1].$merge.whenMatched);
        };

        const [updateOfOneTask] = await getUpdates(filters.slice(0, 1));

        for (const update of await getUpdates(filters)) expect(update).toEqual(updateOfOneTask);
    });
});

describe('ReactiveTaskOps.executePlanningPipeline with long ids and filters', () => {
    const MAX_COMMAND_BYTES = 16 * 1024 * 1024;

    it.each<[string, number, Document[]]>([
        ['short filters', 1000, range(10).map((n) => ({ n }))],
        ['long filters', 430, range(10).map((n) => ({ n, note: '€'.repeat(300_000) }))],
        ['long filters with an expression', 430, range(10).map((n) => ({ note: '€'.repeat(200_000), $expr: { $gt: ['$n', n] } }))],
    ])('sends every id for every filter in commands that the server accepts: %s', async (_, count, filters) => {
        const ids = range(count).map((index) => `${index} ${'€'.repeat(600)}`);
        const entry = makeEntry(() => ({ toArray: async () => [] }), filters);
        await new ReactiveTaskOps({ getEntry: () => entry } as never, jest.fn()).executePlanningPipeline('src', ids);

        const pipelines = entry.sourceCollection.aggregate.mock.calls.map(([pipeline]) => pipeline);
        expect(Math.max(...pipelines.map((pipeline) => calculateObjectSize({ pipeline })))).toBeLessThan(MAX_COMMAND_BYTES);
        const branches = pipelines.flatMap((pipeline) => [pipeline, ...pipeline.filter((stage) => stage.$unionWith).map((stage) => stage.$unionWith.pipeline)]);
        expect(branches.flatMap(([firstStage]) => firstStage.$match._id.$in)).toHaveLength(ids.length * filters.length);
    });
});
