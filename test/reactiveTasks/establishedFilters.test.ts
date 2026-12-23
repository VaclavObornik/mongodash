import { BSONRegExp, Document } from 'mongodb';
import { createSandbox } from 'sinon';
import { translateTaskFilter } from '../../src/reactiveTasks/validateTaskFilter';
import { getNewInstance, waitUntil } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

type Case = [name: string, filter: Document, scanned: string[], message?: RegExp, live?: string[]];

const every = ['active', 'number', 'other', 'text'];
const NOT_AS_WRITTEN = /does not read this filter as written/;
const ONLY_AN_OBJECT = /such as { status: 'active' } is only an object and counts as true/;

/** The results were recorded with version 2.10.10. */
const CASES: Case[] = [
    ['an expression after a query in $or', { $or: [{ a: 'active' }, { $eq: ['$a', 5] }] }, every, ONLY_AN_OBJECT],
    ['an expression after a query in $and', { $and: [{ a: 'active' }, { $eq: ['$a', 5] }] }, ['number'], ONLY_AN_OBJECT],
    ['an expression that can fail after a query', { $or: [{ a: 'active' }, { $gt: [{ $size: '$tags' }, 0] }] }, every, ONLY_AN_OBJECT],
    ['a query in a list of $not', { $not: [{ a: 'active' }] }, every, /uses the expression { '\$not': \[ { '\$eq': \[ { '\$ifNull': \[ '\$0', null \]/],
    ['an expression in a list of $not', { $not: [{ $in: ['x', '$tags'] }] }, ['active', 'number', 'text'], NOT_AS_WRITTEN],
    ['two expressions in a list of $not', { $not: [{ $eq: ['$a', 'active'] }, { $eq: ['$a', 5] }] }, every, NOT_AS_WRITTEN],
    ['an empty list in $not', { $not: [] }, [], /'\$not' takes exactly one condition/],
    ['a text in $not', { a: 'active', $not: 'x' }, ['active'], NOT_AS_WRITTEN],
    ['a text between queries', { $or: [{ a: 'active' }, 'text'] }, ['active'], NOT_AS_WRITTEN],
    ['$and without a list', { $and: { a: 'active' } }, every, /Value for '\$and' must be an array/],
    ['false between queries', { $and: [false, { a: 'active' }] }, ['active'], /The value false in the place of a condition counts as true/],
    ['null between queries', { $or: [null, { a: 'active' }] }, every, /The value null in the place of a condition counts as true/],
    ['a list between queries', { $or: [[{ a: 'active' }], { a: 5 }] }, ['number'], /A list in the place of a condition is read as fields/],
    ['$mod under $not', { $not: { a: { $mod: [4, 1] } } }, [], /Operator '\$mod' on field 'a' is not supported/],
    ['$expr with false', { $expr: false }, every, /ignores the filter, so every document matches/],
    ['a BSONRegExp as the value', { a: new BSONRegExp('^act') }, [], /uses the expression .*BSONRegExp/],
    ['a pattern that starts with a dollar sign', { a: /$|act/ }, [], NOT_AS_WRITTEN],
    [
        '$in without a list after a condition that is never true',
        { a: 'nothing', b: { $in: 'x' } },
        [],
        /'\$in' on field 'b': it must be an array\. All the tasks stop/,
    ],
    ['$type "number"', { a: { $type: 'number' } }, [], /'\$type' on field 'a' got 'number'.* never matches now/],
    ['$ne with a regular expression', { a: { $ne: /^act/ } }, every, /'\$ne' on field 'a'.* matches every document now/],
    ['$$ROOT', { $eq: ['$$ROOT.a', 'active'] }, ['active'], /means the change event .* so a change never matches/, []],
    ['$getField without input', { $eq: [{ $getField: 'a' }, 'active'] }, ['active'], /means the change event .* so a change never matches/, []],
    ['$$ROOT compared with a field', { $eq: ['$$ROOT.a', '$a'] }, every, /means the change event .* so a change can be missed/, ['other']],

    ['$$ROOT where nothing gets lost', { $ne: ['$$ROOT.a', 'active'] }, ['number', 'other', 'text']],
    ['a constant next to a query', { $and: [true, { a: 'active' }] }, ['active']],
    ['$not without a list', { $not: { a: 'active' } }, ['number', 'other', 'text']],
    ['$expr next to a query', { $or: [{ a: 'active' }, { $expr: { $eq: ['$a', 5] } }] }, ['active', 'number']],
    ['$nor, which stopped all tasks', { $nor: [{ a: 'active' }, { $eq: ['$a', 5] }] }, ['other', 'text']],
];

describe('reactiveTasks - filters keep the result of the released versions', () => {
    const instance = getNewInstance();
    const errors: string[] = [];
    const processed: string[][] = CASES.map(() => []);

    beforeAll(async () => {
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
        const { mongodash } = instance;
        mongodash.configureForTesting();
        const documents = [
            { _id: 'active', a: 'active', tags: ['x', 'y'] },
            { _id: 'number', a: 5, tags: [] },
            { _id: 'other' },
            { _id: 'text', a: 'text', tags: 'x' },
        ];
        const insertAll = async (prefix: string) => {
            const prefixed = documents.map((document) => ({ ...document, _id: `${prefix}-${document._id}` }));
            await Promise.all(CASES.map((_, index) => mongodash.getCollection<any>(`filtered${index}`).insertMany(prefixed)));
        };

        for (const [index, [, filter]] of CASES.entries()) {
            const handler = async ({ docId }: { docId: unknown }) => {
                processed[index].push(String(docId));
            };
            await mongodash.reactiveTask({ task: `filter-${index}`, collection: `filtered${index}`, filter, handler });
        }
        const { waitUntilPlanned } = await createPlanningProbe(mongodash);
        await insertAll('scanned');
        await mongodash.startReactiveTasks();
        await waitUntilPlanned();
        await insertAll('live');
        await waitUntilPlanned();
        for (const index of CASES.keys()) {
            const tasks = mongodash.getCollection(`filtered${index}_tasks`);
            await waitUntil(async () => (await tasks.countDocuments({ lastFinalizedAt: null })) === 0, { message: `the tasks of filter ${index} ran` });
        }
    }, 60000);

    afterAll(() => instance.cleanUpInstance());

    it.each(CASES.map(([name, , scanned, message, live = scanned], index) => ({ name, index, scanned, message, live })))(
        'with $name',
        ({ index, scanned, message, live }) => {
            const idsOf = (prefix: string) =>
                processed[index]
                    .filter((id) => id.startsWith(prefix))
                    .map((id) => id.slice(prefix.length))
                    .sort();
            expect(idsOf('scanned-')).toEqual(scanned);
            expect(idsOf('live-')).toEqual(live);

            const reports = errors.filter((error) => error.startsWith(`Task 'filter-${index}': `));
            expect(reports).toEqual(message ? [expect.stringMatching(message)] : []);
            expect(reports.every((report) => report.endsWith('This stays so in 2.x. Version 3.0 will read filters exactly as find() does.'))).toBe(true);
        },
    );
});

describe('reactiveTasks - the stored form of a filter', () => {
    const expression = { $eq: ['$b', 1] };
    const isA = { $eq: [{ $ifNull: ['$a', null] }, 'a'] };

    it.each<[string, Document, Document]>([
        ['a query', { a: 'a' }, isA],
        ['an expression', expression, expression],
        ['$expr', { $expr: expression }, expression],
        ['$expr next to a query', { a: 'a', $expr: expression }, { $and: [isA, expression] }],
        ['$expr in $or', { $or: [{ a: 'a' }, { $expr: expression }] }, { $or: [isA, expression] }],
        ['a nested $expr', { $expr: { $expr: expression } }, expression],
        ['a nested $expr next to a field', { a: { $options: '' }, $expr: { $expr: expression } }, { $expr: expression }],
    ])('is the same as in version 2.10.12 for %s, so an upgrade starts no scan', (_name, filter, stored) => {
        expect(translateTaskFilter(filter, 'tested').established).toEqual({ filter: stored, mistakes: [] });
    });

    it('is kept when $in has no list and MongoDB may skip it because of the condition next to it', () => {
        const isNeverTrue = { $eq: ['x', 'y'] };
        expect(translateTaskFilter({ a: { $in: 'x' }, $expr: isNeverTrue }, 'tested').established?.filter).toEqual({
            $and: [{ $in: [{ $ifNull: ['$a', null] }, 'x'] }, isNeverTrue],
        });
        expect(() => translateTaskFilter({ a: { $in: 'x' } }, 'tested')).toThrow(/must be an array/);
    });
});

describe('reactiveTasks - a check of the filter that fails for another reason', () => {
    const instance = getNewInstance();
    const sandbox = createSandbox();
    const errors: string[] = [];

    beforeAll(async () => {
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
    });
    afterEach(() => sandbox.restore());
    afterAll(() => instance.cleanUpInstance());

    it('neither refuses nor reports a valid filter, and keeps the established form', async () => {
        const source = instance.mongodash.getCollection('checked');
        const timeout = Object.assign(new Error('operation exceeded time limit'), { name: 'MongoServerError', code: 50, codeName: 'MaxTimeMSExpired' });
        let calls = 0;
        const original = source.aggregate.bind(source);
        sandbox.stub(source, 'aggregate').callsFake((...args: any[]) => {
            calls += 1;
            if (calls % 2) throw timeout;
            return (original as any)(...args);
        });
        const mixed = { $or: [{ a: 1 }, { $eq: ['$b', 1] }] };

        for (let index = 0; index < 10; index++) {
            await instance.mongodash.reactiveTask({ task: `valid-${index}`, collection: 'checked', filter: { a: index }, handler: async () => {} });
        }
        calls = 0;
        await instance.mongodash.reactiveTask({ task: 'mixed', collection: 'checked', filter: mixed, handler: async () => {} });

        const registry = instance.mongodash._scheduler.getRegistry();
        expect(registry.getAllTasks()).toHaveLength(11);
        expect(registry.getTask('mixed')!.filter).toBe(mixed);
        expect(errors).toEqual([]);
    });
});

describe('reactiveTasks - executionHistoryLimit that is not an integer', () => {
    it.each([
        [2.5, 2],
        ['1.9', 1],
        [NaN, 5],
        [Infinity, 2 ** 31],
    ])(
        'finishes the task with a limit of %s, which counts as %s',
        async (executionHistoryLimit, counted) => {
            const instance = getNewInstance();
            const errors: string[] = [];
            instance.setOnError((error) => errors.push(error.message));
            await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
            const { mongodash } = instance;
            mongodash.configureForTesting();
            try {
                await mongodash.reactiveTask({ task: 'limited', collection: 'limited', executionHistoryLimit, handler: async () => {} } as any);
                await mongodash.getCollection<any>('limited').insertOne({ _id: 'doc' });
                await mongodash.startReactiveTasks();
                await waitUntil(() => mongodash.getCollection('limited_tasks').findOne({ status: 'completed' }), {
                    timeoutMs: 15000,
                    message: 'the task finished',
                });
            } finally {
                await instance.cleanUpInstance();
            }
            expect(errors).toEqual([expect.stringMatching(new RegExp(`'executionHistoryLimit' must be an integer.* It counts as ${counted} now\\.`))]);
        },
        30000,
    );
});
