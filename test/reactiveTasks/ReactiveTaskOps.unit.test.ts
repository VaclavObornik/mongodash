import { range } from 'lodash';
import { Document } from 'mongodb';
import { calculateObjectSize } from '../../src/mongoCompatibility';
import { isDuplicateKeyError, ReactiveTaskOps } from '../../src/reactiveTasks/ReactiveTaskOps';
import { toStoredConfig } from '../../src/reactiveTasks/triggerSignature';

// The shapes below mirror what MongoDB actually returns for a $merge collision
// on the planning index (verified against a live server): code 11000 plus
// keyPattern/keyValue, and an errmsg naming the index.
const PLANNING_KEY_PATTERN = { sourceDocId: 1, task: 1 };

describe('isDuplicateKeyError', () => {
    it('detects the planning-index duplicate-key race', () => {
        expect(isDuplicateKeyError({ code: 11000, keyPattern: PLANNING_KEY_PATTERN })).toBe(true);
        expect(isDuplicateKeyError({ code: 11001, keyPattern: PLANNING_KEY_PATTERN })).toBe(true);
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
        let isGivenUp = recreations === 0;
        const recreateIndexes = jest.fn(async () => {
            isGivenUp = true;
        });
        const entry = { ...makeEntry(() => ({ toArray: () => Promise.reject(error) })), repository: { recreateIndexes } };
        const ops = new ReactiveTaskOps({ getEntry: () => entry } as never, jest.fn());

        const outcome = await ops.executePlanningPipeline('src', [1], undefined, () => isGivenUp).catch((reason) => reason);

        // A collision is harmless, so nobody has to know about it.
        expect(outcome).toBe(recreations > 0 ? error : undefined);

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
        await expect(ops.executePlanningPipeline('missing', [1])).resolves.toEqual([]);
        expect(onTaskPlanned).not.toHaveBeenCalled();
    });
});

describe('ReactiveTaskOps.executePlanningPipeline with an error of the server', () => {
    const FILTERS = [{ n: 1 }, { n: 2 }, { n: 3 }];
    const run = (error: object) => {
        const fails = (pipeline: Document[]) => JSON.stringify(pipeline).includes('"n":2');
        const toArray = async (pipeline: Document[]) => {
            if (fails(pipeline)) throw Object.assign(new Error('the server failed'), error);
            return [];
        };
        const entry = makeEntry((pipeline) => ({ toArray: () => toArray(pipeline) }), FILTERS);
        const onTaskPlanned = jest.fn();
        const planning = new ReactiveTaskOps({ getEntry: () => entry } as never, onTaskPlanned).executePlanningPipeline('src', [1]);
        return { planning, onTaskPlanned, aggregate: entry.sourceCollection.aggregate };
    };

    it('returns the task that the server refuses, and plans the others', async () => {
        const { planning, onTaskPlanned } = run({ code: 2 });
        expect(await planning).toEqual([{ task: 't2', error: expect.objectContaining({ message: 'the server failed' }) }]);
        expect(onTaskPlanned).toHaveBeenCalledTimes(2);
    });

    it.each([
        ...[6, 64, 91, 134, 175, 433, 449, 462, 473, 10107, 11600, 11601].map((code): [string, object] => [`the code ${code}`, { code }]),
        ['the label RetryableError', { code: 99999, errorLabels: ['RetryableError'] }],
        ['the label SystemOverloadedError', { code: 99999, errorLabels: ['Other', 'SystemOverloadedError'] }],
        ['the class MongoWriteConcernError', { name: 'MongoWriteConcernError', code: 100 }],
        ['no code', {}],
        ['a code that is a text', { code: 'ECONNRESET' }],
    ] as [string, object][])('rejects after a temporary error with %s, without other tries', async (_, error) => {
        const { planning, onTaskPlanned, aggregate } = run(error);
        await expect(planning).rejects.toThrow('the server failed');
        expect(onTaskPlanned).not.toHaveBeenCalled();
        expect(aggregate).toHaveBeenCalledTimes(1);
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
