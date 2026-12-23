import { Collection, Document } from 'mongodb';
import { createSandbox } from 'sinon';
import { ExpressionCheckUnavailableError, findInvalidExpressionError, normalizeTaskFilter } from '../../src/reactiveTasks/validateTaskFilter';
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
            ['a list', [{ a: 1 }], /Expected an object/],
            ['a text', '$a' as unknown as Document, /Expected an object/],
            ['a query operator without a field', { $where: 'this.a === 1' }, /\$where/],
            ['a mistyped operator', { $eqq: ['$a', 1] }, /\$eqq/],
            ['a mistyped operator inside an expression', { $and: [{ $gt: [{ $sizee: '$tags' }, 0] }] }, /\$sizee/],
            ['a mistyped operator next to a query', { $and: [{ a: 1 }, { $gtt: ['$b', 1] }] }, /\$gtt/],
            ['a mistyped operator of a field', { a: { $gtt: 1 } }, /\$gtt/],
            ['more operators in one expression', { $eq: ['$a', 1], $gt: ['$b', 1] }, /exactly one field/],
            ['a wrong number of arguments', { $eq: ['$a'] }, /exactly 2 arguments/],
            ['an unknown variable', { $eq: ['$$unknown', 1] }, /unknown/],
            ['an invalid field path', { 'a..b': 1 }, /FieldPath/],
            ['a path that is too long only in the change stream', { [Array(199).fill('a').join('.')]: 1 }, /FieldPath is too long/],
            ['an operator inside a compared value', { a: [{ $gt: 1 }] }, /\$gt/],
            ['a flag that MongoDB does not know', { name: /x/g }, /flag in regex options: g/],
            ['an invalid regular expression', { name: { $regex: '(' } }, /Invalid Regex/],
            ['$in without an array', { a: { $in: 'x' } }, /'\$in' on field 'a': it must be an array/],
            ['$nin without an array', { a: { $nin: null } }, /'\$nin' on field 'a': it must be an array/],
            ['$type with a lone dollar sign', { a: { $type: '$' } }, /'\$type' on field 'a': '\$'/],
            ['an unsupported operator of a field under $not', { $not: { tags: { $all: ['x'] } } }, /\$all/],
            ['an unsupported operator of a field that an expression could have', { $and: [{ a: { $mod: [4, 1] } }] }, /\$mod/],
            ['$nor without a list', { $nor: { a: 1 } }, /Value for '\$nor' must be an array/],
            ['an expression with a constant in $in that is no list', { $in: ['$a', 'x'] }, /'\$in' needs an array/],
            ['$regex with a field next to an expression', { name: { $regex: '$status' }, $or: [{ $eq: ['$b', 1] }, { a: 1 }] }, /'\$regex' of field 'name'/],
            ['$in with a field next to an expression', { status: { $in: '$tags' }, $or: [{ $eq: ['$b', 1] }, { a: 1 }] }, /'\$in' of field 'status'/],
            ['$options with a field in $nor', { $nor: [{ name: { $regex: 'x', $options: '$flags' } }] }, /'\$options' of field 'name'/],
            ['a constant in $in that is no list in $nor', { $nor: [{ a: { $in: { $literal: 'x' } } }] }, /'\$in' on field 'a': it must be an array/],
            ['$in with a constant that is no list', { a: { $in: { $literal: 'x' } } }, /'\$in' on field 'a': it must be an array/],
            ['$nin with a constant that is no list', { a: { $nin: { $const: 5 } } }, /'\$nin' on field 'a': it must be an array/],
            ['an expression with such a constant in $in', { $not: { $in: ['$a', { $literal: null }] } }, /'\$in' needs an array/],
            ['a constant pattern that is invalid in $nor', { $nor: [{ a: { $regex: { $literal: '(' } } }] }, /Regular expression is invalid|Invalid Regex/],
            ['a computed value in $nor', { $nor: [{ total: { $gt: { $add: ['$price', 1] } } }] }, /'\$gt' of field 'total'/],
            ['a computed part of a value in $nor', { $nor: [{ size: { width: { $add: ['$price', 1] } } }] }, /the value of field 'size'/],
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

        it.each<[string, Document]>([
            ['an expression with a field in $in', { $in: ['vip', '$tags'] }],
            ['a query with a constant list in $in', { status: { $in: { $literal: ['$a', 1] } } }],
            ['a query with a field in $in, which released versions run', { status: { $in: '$tags' } }],
            ['fields that are only compared in $nor', { $nor: [{ a: '$b' }, { c: { $in: ['$d', { $literal: '$e' }] } }, { f: { $exists: '$g' } }] }],
            [
                'a constant pattern in $nor',
                { $nor: [{ name: { $regex: { $literal: '^a' }, $options: { $literal: 'i' } } }, { name: { $regex: { $const: 'b$' } } }] },
            ],
            ['a constant list in $nor', { $nor: [{ a: { $in: { $literal: ['$x', 1] } } }, { a: { $nin: { $const: [1] } } }] }],
            ['an expression that can fail in $expr', { $nor: [{ $expr: { $gt: [{ $size: '$tags' }, 0] } }] }],
        ])('accepts %s', async (_name, filter) => {
            await register(filter);
            expect(instance.mongodash._scheduler.getRegistry().getTask('tested')).toBeDefined();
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

        describe('registered without a connection to the database', () => {
            const sandbox = createSandbox();
            afterEach(() => sandbox.restore());

            const registerOffline = async (filter: Document, task: string, handler?: any) => {
                const source = instance.mongodash.getCollection(`${task}Source`);
                sandbox.stub(source, 'aggregate').throws(Object.assign(new Error('connection closed'), { name: 'MongoNetworkError' }));
                await register(filter, task, handler);
                sandbox.restore();
            };

            it('refuses the filter at the start and runs the other tasks', async () => {
                const errors: string[] = [];
                instance.setOnError((error) => errors.push(error.message));
                const processed: unknown[] = [];
                await registerOffline({ $eqq: ['$a', 1] }, 'broken');
                await registerOffline({ a: 1 }, 'healthy', async ({ docId }: { docId: unknown }) => {
                    processed.push(docId);
                });

                await instance.mongodash.startReactiveTasks();
                await instance.mongodash.getCollection<any>('healthySource').insertOne({ _id: 'doc', a: 1 });

                await waitUntil(() => processed.length === 1, { message: 'the healthy task ran' });
                expect(errors).toEqual([expect.stringMatching(/Task 'broken'.*\$eqq/)]);
                expect(instance.mongodash._scheduler.getRegistry().getTask('broken')).toBeUndefined();
            });

            it('reports a mistake that 2.x has always accepted at the start', async () => {
                const errors: string[] = [];
                instance.setOnError((error) => errors.push(error.message));
                await registerOffline({ $not: [{ a: 1 }, { b: 1 }] }, 'mistaken');
                expect(errors).toEqual([]);

                await instance.mongodash.startReactiveTasks();
                expect(errors).toEqual([expect.stringMatching(/Task 'mistaken'.*Version 3\.0 will read filters exactly as find\(\) does/)]);
                expect(instance.mongodash._scheduler.getRegistry().getTask('mistaken')).toBeDefined();
            });
        });

        it.each<[string, Document]>([
            ['$nor', { $nor: [{ status: 'draft' }, { status: 'closed' }] }],
            ['a regular expression in $regex', { status: { $regex: /^PAID/i } }],
            ['$literal', { currency: { $eq: { $literal: '$usd' } } }],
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
    });

    describe('values that only look wrong', () => {
        it.each<[string, Document]>([
            ['$in with an empty list', { a: { $in: [] } }],
            ['$in with a field', { a: { $in: '$allowed' } }],
            ['$in with an expression', { a: { $in: { $ifNull: ['$allowed', []] } } }],
            ['$type with a field', { a: { $type: '$kind' } }],
            ['$type missing', { a: { $type: 'missing' } }],
            ['$lte with a variable', { a: { $lte: '$$NOW' } }],
        ])('accepts %s', (_name, filter) => {
            const mistakes: string[] = [];
            expect(normalizeTaskFilter(filter, 'tested', (mistake) => mistakes.push(mistake))).toBeDefined();
            expect(mistakes).toEqual([]);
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

        it('throws when the server refuses everything', async () => {
            const collection = collectionWith(() => {
                throw serverError('not authorized');
            });
            await expect(findInvalidExpressionError(collection, { $eq: [1, 1] })).rejects.toThrow(ExpressionCheckUnavailableError);
        });

        it('ignores an error that does not repeat', async () => {
            let calls = 0;
            const collection = collectionWith(() => {
                calls += 1;
                if (calls === 1) throw serverError('interrupted');
            });
            expect(await findInvalidExpressionError(collection, { $eq: [1, 1] })).toBeNull();
        });

        it.each([1, 3])('throws when the connection is lost at query %i', async (lostAt) => {
            let calls = 0;
            const collection = collectionWith(() => {
                calls += 1;
                if (calls === lostAt) throw Object.assign(new Error('connect ECONNREFUSED'), { name: 'MongoServerSelectionError' });
                if (calls !== 2) throw serverError('interrupted');
            });
            await expect(findInvalidExpressionError(collection, { $eq: [1, 1] })).rejects.toThrow(ExpressionCheckUnavailableError);
            expect(calls).toBe(lostAt);
        });

        it('returns an error of the driver that cannot serialize the value', async () => {
            const collection = collectionWith((expression) => {
                if (expression !== true) throw Object.assign(new Error('Unsupported BSON version'), { name: 'BSONVersionError' });
            });
            expect((await findInvalidExpressionError(collection, {}))?.message).toBe('Unsupported BSON version');
        });
    });
});
