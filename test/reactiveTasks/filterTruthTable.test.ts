import { chunk, fromPairs, mapValues } from 'lodash';
import { Binary, BSONSymbol, Code, Db, Decimal128, Document, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp } from 'mongodb';
import { ReactiveTaskHandler } from '../../src';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

/**
 * Every filter against every stored value: the library must select exactly the documents that find() selects.
 * FULL_FILTER_TABLE=1 adds every combination of operator and operand type.
 */
const isFullTable = Boolean(process.env.FULL_FILTER_TABLE);
const TEST_TIMEOUT_MS = isFullTable ? 600000 : 120000;
/** Shorter than the limit of the test, so that the message of the wait is shown. */
const WAIT_TIMEOUT_MS = TEST_TIMEOUT_MS / 2;

const DATE = new Date('2024-01-01');
const OID = new ObjectId('65f000000000000000000001');
const POINT = { type: 'Point', coordinates: [1, 1] };

const VALUES: Record<string, unknown> = {
    null: null,
    int5: new Int32(5),
    int4: 4,
    int6: 6,
    long5: Long.fromNumber(5),
    double5: new Double(5),
    'double5.5': 5.5,
    dec5: Decimal128.fromString('5'),
    'dec4.9': Decimal128.fromString('4.9'),
    NaN: NaN,
    decNaN: Decimal128.fromString('NaN'),
    Infinity: Infinity,
    '-Infinity': -Infinity,
    0: 0,
    1: 1,
    abc: 'abc',
    ABC: 'ABC',
    "''": '',
    "'5'": '5',
    dollar: '$price',
    symbol: new BSONSymbol('abc'),
    date: DATE,
    dateOld: new Date(0),
    dateFuture: new Date('2100-01-01'),
    true: true,
    false: false,
    oid: OID,
    otherOid: new ObjectId('65f000000000000000000002'),
    '{}': {},
    '{k:1}': { k: 1 },
    '{k:2}': { k: 2 },
    '{k:null}': { k: null },
    '{k:[1,2]}': { k: [1, 2] },
    '{k:{z:1}}': { k: { z: 1 } },
    '{k:1,q:1}': { k: 1, q: 1 },
    binary: new Binary(Buffer.from('b')),
    timestamp: new Timestamp({ t: 1, i: 1 }),
    code: new Code('x'),
    codeWithScope: new Code('x', { a: 1 }),
    regex: /abc/,
    MinKey: new MinKey(),
    MaxKey: new MaxKey(),
    point: POINT,
    farPoint: { type: 'Point', coordinates: [50, 50] },
    '[]': [],
    '[5]': [5],
    '[4,6]': [4, 6],
    '[9]': [9],
    '[abc]': ['abc'],
    '[abc,x]': ['abc', 'x'],
    '[null]': [null],
    '[[5]]': [[5]],
    '[date]': [DATE],
    '[regex]': [/abc/],
    '[{k:1}]': [{ k: 1 }],
    '[{k:1},{k:2}]': [{ k: 1 }, { k: 2 }],
    '[{k:5,q:1},{k:1,q:5}]': [
        { k: 5, q: 1 },
        { k: 1, q: 5 },
    ],
};
let serverClockOffsetMs = 0;
const VALUE_IDS = ['missing', 'justNow', ...Object.keys(VALUES)];
const createFields = (id: string): Document => {
    if (id === 'missing') return {};
    return { v: id === 'justNow' ? new Date(Date.now() + serverClockOffsetMs) : VALUES[id] };
};

const FILTERS: Record<string, Document> = {
    empty: {},
    'v: 5': { v: 5 },
    'v: null': { v: null },
    "v: 'abc'": { v: 'abc' },
    'v: date': { v: DATE },
    'v: {k:1}': { v: { k: 1 } },
    'v: [5]': { v: [5] },
    $ne: { v: { $ne: 5 } },
    '$ne null': { v: { $ne: null } },
    $gt: { v: { $gt: 5 } },
    '$gte text': { v: { $gte: 'abc' } },
    $lt: { v: { $lt: 5 } },
    '$lt true': { v: { $lt: true } },
    '$lte date': { v: { $lte: DATE } },
    '$gte null': { v: { $gte: null } },
    range: { v: { $gt: 4, $lt: 6 } },
    $in: { v: { $in: [5, null, 'abc'] } },
    '$in with a regex': { v: { $in: [/^a/, 5] } },
    '$nin with a regex': { v: { $nin: [/^a/, null] } },
    $exists: { v: { $exists: true } },
    'not $exists': { v: { $exists: false } },
    $regex: { v: { $regex: '^a', $options: 'i' } },
    RegExp: { v: /abc/ },
    '$regex with a dollar sign': { v: { $regex: '$' } },
    '$type name': { v: { $type: 'string' } },
    '$type number': { v: { $type: 'number' } },
    '$type code': { v: { $type: 16 } },
    '$type list': { v: { $type: [1, 'string', 'array'] } },
    $size: { v: { $size: 1 } },
    $mod: { v: { $mod: [4, 1] } },
    $all: { v: { $all: [4, 6] } },
    '$all with $elemMatch': { v: { $all: [{ $elemMatch: { k: 1 } }, { $elemMatch: { k: 2 } }] } },
    '$elemMatch value': { v: { $elemMatch: { $gt: 4, $lt: 6 } } },
    '$elemMatch with $all': { v: { $elemMatch: { $all: [1, 5] } } },
    '$elemMatch with an empty $nin': { v: { $elemMatch: { $nin: [] } } },
    '$elemMatch with $not of nothing': { v: { $elemMatch: { $not: { $in: [] } } } },
    '$nor $elemMatch with $all': { $nor: [{ v: { $elemMatch: { $all: ['abc'] } } }] },
    '$elemMatch document': { v: { $elemMatch: { k: { $gt: 1 }, q: 1 } } },
    '$not $gt': { v: { $not: { $gt: 5 } } },
    '$not regex': { v: { $not: /abc/ } },
    '$not $elemMatch': { v: { $not: { $elemMatch: { $gt: 4 } } } },
    $nor: { $nor: [{ v: { $lt: 5 } }, { v: 'abc' }] },
    '$nor $nor': { $nor: [{ $nor: [{ v: { $gte: 5 } }] }] },
    '$or with a missing field': { $or: [{ v: null }, { v: { $lte: DATE } }] },
    '$and inside $or': { $or: [{ $and: [{ v: { $gte: 5 } }, { v: { $ne: 6 } }] }, { v: 'abc' }] },
    'v.k: 1': { 'v.k': 1 },
    'v.k: null': { 'v.k': null },
    'v.k $gt': { 'v.k': { $gt: 1 } },
    'v.k $exists': { 'v.k': { $exists: false } },
    'v.k $in': { 'v.k': { $in: [2, 5] } },
    'v.k.z': { 'v.k.z': 1 },
    'v.0': { 'v.0': { $gte: 5 } },
    'v.0.k': { 'v.0.k': { $ne: 1 } },
    $bitsAllSet: { v: { $bitsAllSet: [0, 2] } },
    $geoWithin: { v: { $geoWithin: { $centerSphere: [[1, 1], 0.1] } } },
    $jsonSchema: { $jsonSchema: { required: ['v'], properties: { v: { bsonType: ['string', 'array'] } } } },
    '$jsonSchema without other fields': { $jsonSchema: { properties: { _id: {}, v: { enum: [5, 'abc', '$price'] } }, additionalProperties: false } },
    '$nor $jsonSchema': { $nor: [{ $jsonSchema: { required: ['v'] } }] },
    $comment: { $comment: '$v is five', v: 5 },
    '$comment inside $or': { $or: [{ $comment: 'five', v: 5 }, { v: 'abc' }] },
    'query and $expr': { v: { $type: 'number' }, $expr: { $gte: ['$v', 5] } },
    'query that protects $expr': { $expr: { $in: ['abc', '$v'] }, v: { $type: 'array' } },
    '$and that protects $expr': { $and: [{ $expr: { $gt: [{ $divide: [10, '$v'] }, 1] } }, { v: { $gt: 0, $not: { $type: 'array' } } }] },
    '$or with $expr': { $or: [{ v: 'abc' }, { $expr: { $eq: [{ $type: '$v' }, 'date'] } }] },
    '$nor with $expr': { $nor: [{ $expr: { $gt: ['$v', 5] } }] },
    '$expr field': { $expr: '$v' },
    '$expr constant': { $expr: true },
    '$expr $literal': { $expr: { $eq: ['$v', { $literal: '$price' }] } },
    '$expr $$ROOT.v': { $expr: { $gt: ['$$ROOT.v', 5] } },
    '$expr $$ROOT': { $expr: { $in: ['v', { $map: { input: { $objectToArray: '$$ROOT' }, in: '$$this.k' } }] } },
    '$expr $$CURRENT': { $expr: { $eq: ['$$CURRENT.v', 5] } },
    '$expr $let of CURRENT': { $expr: { $let: { vars: { CURRENT: '$v' }, in: { $eq: ['$k', 1] } } } },
    '$expr $getField': { $expr: { $eq: [{ $getField: 'v' }, 5] } },
    '$expr on an array': { $expr: { $in: ['abc', { $cond: [{ $isArray: '$v' }, '$v', []] }] } },
    '$expr $$NOW': { $expr: { $and: [{ $eq: [{ $type: '$v' }, 'date'] }, { $lte: ['$v', '$$NOW'] }] } },
    '$$NOW next to a query': { v: { $type: 'date' }, $expr: { $gt: ['$$NOW', '$v'] } },
    '$$NOW inside $nor': { $nor: [{ $expr: { $gt: ['$v', '$$NOW'] } }, { v: null }] },
    '$$NOW inside $and': { $and: [{ v: { $ne: null } }, { $expr: { $gte: ['$$NOW', '$v'] } }] },
};

function createFullTable(): Record<string, Document> {
    const operands: Record<string, unknown> = {
        ...VALUES,
        undefined,
        '[5]': [5],
        '[]': [],
    };
    delete operands.dollar;
    const operators = ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin'];
    const isRefused = (operator: string, operand: unknown) => operand instanceof RegExp && !['$eq', '$in', '$nin'].includes(operator);
    const comparisons = operators.flatMap((operator) =>
        Object.entries(operands)
            .filter(([, operand]) => !isRefused(operator, operand))
            .map(([name, operand]): [string, Document] => [
                `${operator} ${name}`,
                { v: { [operator]: ['$in', '$nin'].includes(operator) ? [operand] : operand } },
            ]),
    );
    const types = [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 13, 14, 15, 16, 17, 18, 19, 127, -1].map((type): [string, Document] => [
        `$type ${type}`,
        { v: { $type: type } },
    ]);
    const paths = ['v.k', 'v.0', 'v.0.k', 'v.k.z'].flatMap((path) =>
        [1, null, { $gt: 1 }, { $exists: true }, { $exists: false }, { $ne: 1 }, { $in: [1, 5] }, { $size: 2 }, { $elemMatch: { $eq: 1 } }].map(
            (condition): [string, Document] => [`${path} ${JSON.stringify(condition)}`, { [path]: condition }],
        ),
    );
    return fromPairs([...comparisons, ...types, ...paths]);
}

const filters = Object.entries(isFullTable ? { ...FILTERS, ...createFullTable() } : FILTERS).map(([name, filter], index) => ({
    name,
    filter,
    collection: `c${index}`,
}));

describe(`Task filters against find(): ${filters.length} filters, ${VALUE_IDS.length} values`, () => {
    jest.setTimeout(TEST_TIMEOUT_MS);

    const PHASES = ['scan', 'insert', 'update', 'replace'];
    const OLD = new Date('2020-01-01');
    let instance: ReturnType<typeof getNewInstance>;
    let db: Db;
    let errors: Error[];
    let infos: string[];

    const forEachFilter = async (callback: (item: (typeof filters)[number]) => Promise<unknown>) => {
        for (const items of chunk(filters, 20)) {
            await Promise.all(items.map(callback));
        }
    };

    const start = async (concurrency: number, createHandler: (name: string) => ReactiveTaskHandler<Document>, { keepDatabase = true } = {}) => {
        await instance?.cleanUpInstance();
        errors = [];
        infos = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance(
            {
                runCronTasks: false,
                reactiveTaskConcurrency: concurrency,
                collectionFactory: null,
                onInfo: ({ message }: { message: string }) => infos.push(message),
            } as any,
            { keepDatabase },
        );
        const { mongodash } = instance;
        db = mongodash.getMongoClient().db();
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, lockHeartbeatMs: 200 });
        await forEachFilter(({ name, filter, collection }) =>
            mongodash.reactiveTask({
                task: name,
                collection,
                filter,
                cleanupPolicy: { deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching' },
                handler: createHandler(name),
            }),
        );
        await mongodash.reactiveTask({ task: 'sentinel', collection: 'sentinels', handler: async () => {} });
    };

    const getDifferences = async (phase: string, getSelected: (item: (typeof filters)[number]) => Promise<string[]> | string[]) => {
        const differences: string[] = [];
        await forEachFilter(async (item) => {
            // Without a condition on _id: with its index, MongoDB evaluates an expression before the condition that protects it.
            const matching = await db.collection<{ _id: string }>(item.collection).find(item.filter).toArray();
            const expected = new Set(matching.map(({ _id }) => _id));
            const selected = new Set(await getSelected(item));
            for (const id of VALUE_IDS.map((valueId) => `${phase}:${valueId}`)) {
                if (expected.has(id) !== selected.has(id)) {
                    differences.push(`${item.name} ${selected.has(id) ? 'selects' : 'misses'} ${id}`);
                }
            }
        });
        return differences;
    };
    const getRecords = async ({ collection }: { collection: string }) =>
        (await db.collection(`${collection}_tasks`).find().project({ sourceDocId: 1 }).toArray()).map(({ sourceDocId }) => sourceDocId);

    const writeRecords = (fields: Document) =>
        forEachFilter(async ({ name, collection }) => {
            const tasks = db.collection(`${collection}_tasks`);
            await tasks.deleteMany({});
            await tasks.insertMany(VALUE_IDS.map((id) => ({ task: name, sourceDocId: `scan:${id}`, attempts: 0, lastObservedValues: null, ...fields })));
        });

    /** The events are planned in order, so the second document shows that the batch of the first one is complete. */
    const waitForPlanning = async () => {
        for (const _id of ['first', 'second']) {
            await db.collection<{ _id: string }>('sentinels').insertOne({ _id });
            await waitUntil(() => db.collection('sentinels_tasks').findOne({ sourceDocId: _id }), { timeoutMs: WAIT_TIMEOUT_MS, message: `${_id} sentinel` });
        }
    };

    beforeAll(async () => {
        await start(0, () => async () => {}, { keepDatabase: false });
        const { localTime } = await db.command({ hello: 1 });
        serverClockOffsetMs = localTime.getTime() - Date.now();
        await forEachFilter(({ collection }) =>
            db
                .collection<{ _id: string }>(collection)
                .insertMany([
                    ...VALUE_IDS.map((id) => ({ _id: `scan:${id}`, ...createFields(id) })),
                    ...VALUE_IDS.flatMap((id) => ['update', 'replace'].map((phase) => ({ _id: `${phase}:${id}`, seed: 1 }))),
                ]),
        );
        await instance.mongodash.startReactiveTasks();
        await waitUntil(() => infos.includes('Reconciliation complete.'), { timeoutMs: WAIT_TIMEOUT_MS, message: 'the startup scan is complete' });
    });
    afterAll(() => instance.cleanUpInstance());

    it('plans the documents that the startup scan finds', async () => {
        expect(await getDifferences('scan', getRecords)).toEqual([]);
        expect(errors).toEqual([]);
    });

    it('plans the documents of insert, update and replace events', async () => {
        await forEachFilter(({ collection }) => db.collection(`${collection}_tasks`).deleteMany({}));
        await forEachFilter(({ collection }) =>
            db.collection<{ _id: string } & Document>(collection).bulkWrite(
                VALUE_IDS.flatMap((id) => [
                    { insertOne: { document: { _id: `insert:${id}`, ...createFields(id) } } },
                    { updateOne: { filter: { _id: `update:${id}` }, update: { $unset: { seed: '' }, $set: { ...createFields(id), other: 1 } } } },
                    { replaceOne: { filter: { _id: `replace:${id}` }, replacement: createFields(id) } },
                ]),
                { ordered: false },
            ),
        );
        await waitForPlanning();

        const differences = await Promise.all(PHASES.slice(1).map((phase) => getDifferences(phase, getRecords)));
        expect(differences.flat()).toEqual([]);
        expect(errors).toEqual([]);
    });

    it('gives the document to the handler only when it matches', async () => {
        const selected = mapValues(fromPairs(filters.map(({ name }) => [name, []])), (): string[] => []);
        let calls = 0;
        const now = new Date();
        await start(20, (name) => async ({ docId, getDocument }) => {
            calls += 1;
            await getDocument();
            selected[name].push(String(docId));
        });
        await writeRecords({ status: 'pending', createdAt: now, updatedAt: now, nextRunAt: now, dueAt: now });
        await instance.mongodash.startReactiveTasks();
        const isDone = async () =>
            calls >= filters.length * VALUE_IDS.length &&
            (await instance.mongodash.countReactiveTasks({ status: ['pending', 'processing', 'processing_dirty'] })) === 0;
        await waitUntil(isDone, { timeoutMs: WAIT_TIMEOUT_MS, intervalMs: 200, message: 'every record processed' });

        expect(await getDifferences('scan', ({ name }) => selected[name])).toEqual([]);
        expect(errors).toEqual([]);
    });

    it('deletes the records of documents that do not match any more', async () => {
        await start(0, () => async () => {});
        await writeRecords({ status: 'completed', createdAt: OLD, updatedAt: OLD, lastFinalizedAt: OLD, nextRunAt: null, dueAt: OLD });
        const metaDocs = db.collection<{ _id: string } & Document>('_mongodash_globals');
        await metaDocs.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { lastCleanupAt: OLD } }, { upsert: true });
        await instance.mongodash.startReactiveTasks();
        await waitUntil(() => metaDocs.findOne({ _id: PLANNER_STATE_DOC_ID, lastCleanupAt: { $gt: OLD } }), {
            timeoutMs: WAIT_TIMEOUT_MS,
            message: 'the cleanup is complete',
        });

        expect(await getDifferences('scan', getRecords)).toEqual([]);
        expect(errors).toEqual([]);
    });
});
