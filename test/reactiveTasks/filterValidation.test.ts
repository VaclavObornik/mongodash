import { Collection, Document } from 'mongodb';
import { findInvalidExpressionError, normalizeTaskFilter } from '../../src/reactiveTasks/validateTaskFilter';
import { getNewInstance, waitUntil } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

describe('reactiveTasks - filter validation', () => {
    describe('with a running scheduler', () => {
        let instance: ReturnType<typeof getNewInstance>;

        beforeEach(async () => {
            instance = getNewInstance();
            await instance.initInstance();
            instance.mongodash.configureForTesting();
        }, 10000);

        afterEach(async () => {
            await instance.cleanUpInstance();
        });

        const register = (filter: Document, task = 'tested', handler = async () => {}) =>
            instance.mongodash.reactiveTask({ task, collection: `${task}Source`, filter, handler });

        it.each<[string, Document, RegExp]>([
            ['a query operator without a field', { $where: 'this.a === 1' }, /\$where/],
            ['a mistyped operator', { $eqq: ['$a', 1] }, /\$eqq/],
            ['a mistyped operator inside an expression', { $and: [{ $gt: [{ $sizee: '$tags' }, 0] }] }, /\$sizee/],
            ['a mistyped operator next to a query', { $and: [{ a: 1 }, { $gtt: ['$b', 1] }] }, /\$gtt/],
            ['a mistyped operator of a field', { a: { $gtt: 1 } }, /\$gtt/],
            ['more operators in one expression', { $eq: ['$a', 1], $gt: ['$b', 1] }, /exactly one field/],
            ['a wrong number of arguments', { $eq: ['$a'] }, /exactly 2 arguments/],
            ['an unknown variable', { $eq: ['$$unknown', 1] }, /unknown/],
            ['an invalid field path', { 'a..b': 1 }, /FieldPath/],
            ['an operator inside a compared value', { a: [{ $gt: 1 }] }, /\$gt/],
            ['a flag that MongoDB does not know', { name: /x/g }, /flag in regex options: g/],
            ['an invalid regular expression', { name: { $regex: '(' } }, /Invalid Regex/],
        ])('refuses %s', async (_name, filter, message) => {
            await expect(register(filter)).rejects.toThrow(message);
            expect(instance.mongodash._scheduler.getRegistry().getAllTasks()).toHaveLength(0);
            expect(instance.mongodash._scheduler.getRegistry().getAllEntries()).toHaveLength(0);
        });

        it('refuses a watchProjection that MongoDB cannot run', async () => {
            const registration = instance.mongodash.reactiveTask({
                task: 'tested',
                collection: 'testedSource',
                watchProjection: { total: { $summ: '$items.price' } },
                handler: async () => {},
            });
            await expect(registration).rejects.toThrow(/watchProjection.*\$summ/);
        });

        it('allows a corrected registration under the same name', async () => {
            await expect(register({ $eqq: ['$a', 1] })).rejects.toThrow();
            await register({ $eq: ['$a', 1] });
            expect(instance.mongodash._scheduler.getRegistry().getTask('tested')).toBeDefined();
        });

        it('keeps the other tasks running when nobody awaited the refused registration', async () => {
            const refused = register({ $eqq: ['$a', 1] }).catch((error: Error) => error.message);
            const processed: unknown[] = [];
            register({ a: 1 }, 'healthy', (async ({ docId }: { docId: unknown }) => {
                processed.push(docId);
            }) as any);

            await instance.mongodash.startReactiveTasks();
            await instance.mongodash.getCollection<any>('healthySource').insertOne({ _id: 'doc', a: 1 });

            await waitUntil(() => processed.length === 1, { message: 'the healthy task ran' });
            expect(await refused).toMatch(/\$eqq/);
        });

        it.each<[string, Document]>([
            ['$nor', { $nor: [{ status: 'draft' }, { status: 'closed' }] }],
            ['$not with a list', { $not: [{ $eq: ['$status', 'draft'] }] }],
            ['$not with a query in a list', { $not: [{ status: 'draft' }] }],
            ['a query next to an expression', { $and: [{ status: 'paid' }, { $gt: ['$amount', 0] }] }],
            ['a regular expression in $regex', { status: { $regex: /^PAID/i } }],
            ['a pattern that starts with a dollar sign', { currency: /$|x/ }],
            ['$literal', { currency: { $eq: { $literal: '$usd' } } }],
            ['$$ROOT', { $eq: ['$$ROOT.status', 'paid'] }],
            ['$$CURRENT', { $eq: ['$$CURRENT.status', 'paid'] }],
            ['short $getField', { $eq: [{ $getField: 'status' }, 'paid'] }],
        ])('runs only for the matching document of the change stream with %s', async (_name, filter) => {
            const processed: unknown[] = [];
            await register(filter, 'tested', (async ({ docId }: { docId: unknown }) => {
                processed.push(docId);
            }) as any);
            const { waitUntilPlanned, waitUntilSettled } = await createPlanningProbe(instance.mongodash);
            await instance.mongodash.startReactiveTasks();
            await waitUntilPlanned();

            const source = instance.mongodash.getCollection<any>('testedSource');
            await source.insertOne({ _id: 'other', status: 'draft', amount: 5, currency: 5 });
            await source.insertOne({ _id: 'matching', status: 'paid', amount: 5, currency: '$usd' });
            await waitUntilSettled();

            expect(processed).toEqual(['matching']);
        });

        it('runs for no document with { $expr: false }', async () => {
            const processed: unknown[] = [];
            await register({ $expr: false }, 'tested', (async ({ docId }: { docId: unknown }) => {
                processed.push(docId);
            }) as any);
            const { waitUntilSettled } = await createPlanningProbe(instance.mongodash);
            await instance.mongodash.startReactiveTasks();

            await instance.mongodash.getCollection<any>('testedSource').insertOne({ _id: 'doc' });
            await waitUntilSettled();

            expect(processed).toEqual([]);
        });
    });

    describe('values that can never match', () => {
        it.each<[string, Document]>([
            ['$in without an array', { a: { $in: 'x' } }],
            ['$nin without an array', { a: { $nin: null } }],
            ['$in with regular expressions only', { a: { $in: [/x/, /y/] } }],
            ['$ne with a regular expression', { a: { $ne: /x/ } }],
            ['$gt with a regular expression', { a: { $gt: /x/ } }],
            ['$type with a number', { a: { $type: 2 } }],
            ['$type with "number"', { a: { $type: 'number' } }],
            ['$type with a list', { a: { $type: ['int', 'long'] } }],
            ['$size with a text', { a: { $size: '3' } }],
            ['$size with a negative number', { a: { $size: -1 } }],
            ['$or without a list', { $or: { a: 1 } }],
            ['$not with two conditions', { $not: [{ a: 1 }, { b: 1 }] }],
        ])('refuses %s', (_name, filter) => {
            expect(() => normalizeTaskFilter(filter, 'tested')).toThrow(/Task 'tested'/);
        });

        it.each<[string, Document]>([
            ['$in with an empty list', { a: { $in: [] } }],
            ['$in with a value next to a regular expression', { a: { $in: [/x/, 'y'] } }],
            ['$in with a field', { a: { $in: '$allowed' } }],
            ['$in with an expression', { a: { $in: { $ifNull: ['$allowed', []] } } }],
            ['$type with a field', { a: { $type: '$kind' } }],
            ['$type missing', { a: { $type: 'missing' } }],
            ['$lte with a variable', { a: { $lte: '$$NOW' } }],
        ])('accepts %s', (_name, filter) => {
            expect(normalizeTaskFilter(filter, 'tested')).toBeDefined();
        });
    });

    describe('expressions', () => {
        it.each<[string, Document]>([
            ['$and with one operand', { $and: { $eq: ['$a', 1] } }],
            ['$not with one operand', { $not: { $eq: ['$a', 1] } }],
            ['$and of fields', { $and: ['$a', '$b'] }],
            ['$not of a field', { $not: '$a' }],
            ['nested logical operators', { $or: [{ $and: [{ $eq: ['$a', 1] }, '$b'] }, { $not: ['$c'] }] }],
        ])('keeps %s unchanged', (_name, filter) => {
            expect(normalizeTaskFilter(filter, 'tested')).toBe(filter);
        });
    });

    describe('findInvalidExpressionError', () => {
        const serverError = (message: string) => Object.assign(new Error(message), { name: 'MongoServerError', code: 168 });
        const collectionWith = (parse: (expression: unknown) => void) =>
            ({
                aggregate: (pipeline: Document[]) => ({ toArray: async () => parse(pipeline[1].$project.parsed[0]) }),
            }) as unknown as Collection<Document>;

        it('returns the error of the server', async () => {
            const collection = collectionWith((expression) => {
                if (expression !== true) throw serverError('Unrecognized expression');
            });
            expect((await findInvalidExpressionError(collection, { $eqq: 1 }))?.message).toBe('Unrecognized expression');
        });

        it('ignores a server that refuses everything', async () => {
            const collection = collectionWith(() => {
                throw serverError('not authorized');
            });
            expect(await findInvalidExpressionError(collection, { $eq: [1, 1] })).toBeNull();
        });

        it('ignores an error that does not repeat', async () => {
            let calls = 0;
            const collection = collectionWith(() => {
                calls += 1;
                if (calls === 1) throw serverError('interrupted');
            });
            expect(await findInvalidExpressionError(collection, { $eq: [1, 1] })).toBeNull();
        });

        it('does not ask again when the server is not reachable', async () => {
            let calls = 0;
            const collection = collectionWith(() => {
                calls += 1;
                throw Object.assign(new Error('connect ECONNREFUSED'), { name: 'MongoServerSelectionError' });
            });
            expect(await findInvalidExpressionError(collection, { $eq: [1, 1] })).toBeNull();
            expect(calls).toBe(1);
        });

        it('returns an error of the driver that cannot serialize the value', async () => {
            const collection = collectionWith((expression) => {
                if (expression !== true) throw Object.assign(new Error('Unsupported BSON version'), { name: 'BSONVersionError' });
            });
            expect((await findInvalidExpressionError(collection, {}))?.message).toBe('Unsupported BSON version');
        });
    });
});
