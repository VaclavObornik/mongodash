import { Document } from 'mongodb';
import { normalizeTaskFilter } from '../../src/reactiveTasks/validateTaskFilter';
import { getNewInstance } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

describe('reactiveTasks - filter values that start with a dollar sign', () => {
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
    ];
    const allExcept = (...ids: string[]) => documents.map(({ _id }) => _id).filter((id) => !ids.includes(id));
    const strings = ['dollar', 'euro', 'level', 'text', 'equalFields'];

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

        it.each(['$usd', '$price.usd', '$5.00', '$ 5', '$$NOW', '$$ROOT.usd', '$$unknown', '5 $', ''])('keeps %j', (text) => {
            expect(valueIn(text)).toBe(text);
        });

        it.each(['$', '$$', '$$$', '$5.', '$.usd', '$a..b', '$a.$b', '$$ 5'])('takes %j as text', (text) => {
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
            expect(() => normalizeTaskFilter({ a: { $in: '$' } }, 'tested')).toThrow(/must be an array/);
        });
    });
});
