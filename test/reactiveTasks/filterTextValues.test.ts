import { Document } from 'mongodb';
import { normalizeTaskFilter } from '../../src/reactiveTasks/validateTaskFilter';
import { getNewInstance } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

describe('reactiveTasks - filter values that start with a dollar sign', () => {
    jest.setTimeout(30_000);

    const past = new Date(0);
    const future = new Date(Date.now() + 1e9);
    const documents: Document[] = [
        { _id: 'dollar', currency: '$', usd: '-', at: past },
        { _id: 'euro', currency: '€', usd: '-', at: past },
        { _id: 'level', currency: '$$$', usd: '-', at: past },
        { _id: 'text', currency: '$usd', usd: '-', at: past },
        { _id: 'equalFields', currency: 'x', usd: 'x', at: future },
        { _id: 'nested', currency: { sign: '$' }, usd: '-', at: past },
        { _id: 'list', currency: ['$', '€'], usd: '-', at: past },
        { _id: 'number', currency: 5, usd: '-', at: past },
        { _id: 'reference', currency: 'x', usd: '-', at: past, bank: { $ref: 'banks', $id: 'x' } },
    ];
    const allExcept = (...ids: string[]) => documents.map(({ _id }) => _id).filter((id) => !ids.includes(id));
    const strings = ['dollar', 'euro', 'level', 'text', 'equalFields', 'reference'];

    describe('in the change stream', () => {
        let instance: ReturnType<typeof getNewInstance>;

        beforeEach(async () => {
            instance = getNewInstance();
            await instance.initInstance();
            instance.mongodash.configureForTesting();
        }, 10000);

        afterEach(async () => {
            await instance.cleanUpInstance();
        });

        it.each<[string, Document, string[]]>([
            ['a lone $', { currency: '$' }, ['dollar']],
            ['a lone $ in $in', { currency: { $in: ['$', '€'] } }, ['dollar', 'euro']],
            ['a lone $ in $nin', { currency: { $nin: ['$'] } }, allExcept('dollar')],
            ['a lone $ in $ne', { currency: { $ne: '$' } }, allExcept('dollar')],
            ['a lone $ in $regex', { currency: { $regex: '$' } }, strings],
            ['more dollar signs', { currency: '$$$' }, ['level']],
            ['a lone $ inside an object', { currency: { sign: '$' } }, ['nested']],
            ['a lone $ inside a list', { currency: ['$', '€'] }, ['list']],
            ['a field path', { currency: '$usd' }, ['equalFields']],
            ['a field path in an operator', { currency: { $eq: '$usd' } }, ['equalFields']],
            ['a path to the id of a DBRef', { currency: '$bank.$id' }, ['reference']],
            ['a path to the id of a DBRef in $ne', { currency: { $ne: '$bank.$id' } }, allExcept('reference')],
            ['$literal', { currency: { $eq: { $literal: '$usd' } } }, ['text']],
            ['$literal in $in', { currency: { $in: [{ $literal: '$usd' }, '$'] } }, ['text', 'dollar']],
            ['a variable', { at: { $lte: '$$NOW' } }, allExcept('equalFields')],
        ])('matches the right documents with %s', async (_name, filter, expected) => {
            const processed: string[] = [];
            await instance.mongodash.reactiveTask({
                task: 'tested',
                collection: 'prices',
                filter,
                handler: async ({ docId }) => {
                    processed.push(String(docId));
                },
            });
            const { waitUntilPlanned, waitUntilSettled } = await createPlanningProbe(instance.mongodash);
            await instance.mongodash.startReactiveTasks();
            await waitUntilPlanned();

            await instance.mongodash.getCollection<any>('prices').insertMany(documents);
            await waitUntilSettled();

            expect(processed.sort()).toEqual([...expected].sort());
        });

        it('takes nothing as text that the server accepts as a path', async () => {
            const parts = ['a', '0', '$', '.', ' ', '$id', '$ref', '$db', '$idx'];
            const pairs = parts.flatMap((first) => parts.map((second) => first + second));
            const strings = [...parts, ...pairs, ...pairs.flatMap((pair) => parts.map((part) => pair + part))].map((text) => `$${text}`);
            const collection = instance.mongodash.getCollection('prices');

            const isAccepted = async (text: string) => {
                const pipeline = [{ $project: { text } }];
                return collection
                    .aggregate(pipeline)
                    .toArray()
                    .then(
                        () => true,
                        () => false,
                    );
            };
            const accepted: string[] = [];
            for (const text of strings) {
                if (await isAccepted(text)) accepted.push(text);
            }

            expect(accepted).toContain('$a.$id');
            expect(accepted.filter((text) => normalizeTaskFilter({ a: text }, 'tested')!.$eq[1] !== text)).toEqual([]);
        }, 60000);

        it('refuses an unknown variable, because it is most likely a typo', async () => {
            const registration = instance.mongodash.reactiveTask({
                task: 'tested',
                collection: 'prices',
                filter: { at: { $lte: '$$NOWW' } },
                handler: async () => {},
            });
            await expect(registration).rejects.toThrow(/undefined variable: NOWW/);
        });
    });

    describe('normal form', () => {
        const valueIn = (value: unknown) => (normalizeTaskFilter({ a: value }, 'tested') as { $eq: unknown[] }).$eq[1];

        const computed = ['$usd', '$price.usd', '$5.00', '$ 5', '$owner.$id', '$a.b.$ref', '$owner.$db.x', '$$NOW', '$$ROOT.usd', '$$ROOT.$id', '$$unknown'];

        it.each([...computed, '5 $', ''])('keeps %j', (text) => {
            expect(valueIn(text)).toBe(text);
        });

        it.each(['$', '$$', '$$$', '$5.', '$.usd', '$a..b', '$a.$b', '$a.$', '$a.$idx', '$a.$id.', '$$ 5'])('takes %j as text', (text) => {
            expect(valueIn(text)).toEqual({ $literal: text });
        });

        it('wraps only the values that need it', () => {
            const date = new Date();
            expect(valueIn({ sign: '$', name: '$usd', list: ['$', 1], date })).toEqual({
                sign: { $literal: '$' },
                name: '$usd',
                list: [{ $literal: '$' }, 1],
                date,
            });
        });

        it('does not touch an expression', () => {
            const expression = { $concat: ['$usd', '-'] };
            expect(normalizeTaskFilter({ a: { $eq: expression } }, 'tested')).toEqual({ $eq: [{ $ifNull: ['$a', null] }, expression] });
        });

        it('refuses a lone $ where text can never match', () => {
            expect(() => normalizeTaskFilter({ a: { $type: '$' } }, 'tested')).toThrow(/\$type/);
            expect(() => normalizeTaskFilter({ a: { $size: '$' } }, 'tested')).toThrow(/\$size/);
            expect(() => normalizeTaskFilter({ a: { $in: '$' } }, 'tested')).toThrow(/must be an array/);
        });
    });
});
