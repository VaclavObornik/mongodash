import { Collection, Decimal128, Document, Long, ObjectId } from 'mongodb';
import { createSandbox } from 'sinon';
import { assertQueryFilter, dependsOnTime, toChangeStreamFilter } from '../../src/reactiveTasks/queryFilter';
import { getNewInstance, waitUntil } from '../testHelpers';
import { isScan, waitForScan } from '../testHelpersReactive';

describe('assertQueryFilter', () => {
    const getError = (filter: unknown): string | null => {
        try {
            assertQueryFilter(filter as Document, 'orders');
            return null;
        } catch (error) {
            return (error as Error).message;
        }
    };

    it.each<[unknown, string]>([
        [{ $eq: ['$status', 'paid'] }, "'$eq' does not start a query. An aggregation expression belongs inside $expr: { $expr: { $eq: ... } }."],
        [{ $not: ['$paid'] }, "'$not' does not start a query. An aggregation expression belongs inside $expr: { $expr: { $not: ... } }."],
        [{ $not: { $eq: ['$n', 5] } }, "'$not' does not start a query. An aggregation expression belongs inside $expr: { $expr: { $not: ... } }."],
        [{ $not: { status: 'paid' } }, "'$not' does not start a query. To negate conditions, use { $nor: [{ ... }] }."],
        [{ $and: [{ $not: [{ status: 'paid' }] }] }, "'$not' does not start a query. To negate conditions, use { $nor: [{ ... }] }."],
        [{ $not: { $or: [{ status: 'paid' }, { amount: 7 }] } }, "'$not' does not start a query. To negate conditions, use { $nor: [{ ... }] }."],
        [{ $not: { active: true, $nor: [{ $and: [{ n: { $gt: 5 } }] }] } }, "'$not' does not start a query. To negate conditions, use { $nor: [{ ... }] }."],
        [{ $not: { $expr: { $gt: ['$n', 5] } } }, "'$not' does not start a query. To negate conditions, use { $nor: [{ ... }] }."],
        [{ $not: { $or: ['$paid', '$free'] } }, "'$not' does not start a query. An aggregation expression belongs inside $expr: { $expr: { $not: ... } }."],
        [
            { $not: [{ $and: [{ $eq: ['$n', 5] }] }] },
            "'$not' does not start a query. An aggregation expression belongs inside $expr: { $expr: { $not: ... } }.",
        ],
        [{ $and: { status: 'paid' } }, "'$and' needs a list of queries, not { status: 'paid' }."],
        [{ status: 'paid', $or: undefined }, "'$or' needs a list of queries, not undefined."],
        [{ $and: [{ $nor: null }] }, "'$nor' needs a list of queries, not null."],
        [{ status: 'paid', $gt: ['$n', 5] }, "'$gt' does not start a query. An aggregation expression belongs inside $expr: { $expr: { $gt: ... } }."],
        [{ $and: [{ n: 1 }, { $gt: ['$n', 5] }] }, "'$gt' does not start a query. An aggregation expression belongs inside $expr: { $expr: { $gt: ... } }."],
        [{ $or: ['$paid', '$free'] }, "'$paid' is not a query. An aggregation expression belongs inside $expr."],
        [[{ status: 'paid' }], "[ { status: 'paid' } ] is not a query. An aggregation expression belongs inside $expr."],
        [{ $where: 'this.n > 1' }, "'$where' cannot be used in the filter of a task. Use $expr instead."],
        [{ $text: { $search: 'a' } }, "'$text' cannot be used in the filter of a task. Use $regex instead."],
        [{ place: { $near: [1, 1] } }, "'$near' cannot be used in the filter of a task. Use $geoWithin instead."],
        [{ $and: [{ place: { $nearSphere: [1, 1] } }] }, "'$nearSphere' cannot be used in the filter of a task. Use $geoWithin instead."],
        [{ $sampleRate: 0.5 }, "'$sampleRate' cannot be used in the filter of a task. It gives another result every time."],
        [{ $or: [{ $expr: { $lt: [{ $rand: {} }, 0.5] } }] }, "'$rand' cannot be used in the filter of a task. It gives another result every time."],
        [
            { $expr: { $ne: ['$ref', { $createObjectId: {} }] } },
            "'$createObjectId' cannot be used in the filter of a task. It gives another result every time.",
        ],
        [{ $expr: { $ne: ['$ref', { $createUUID: {} }] } }, "'$createUUID' cannot be used in the filter of a task. It gives another result every time."],
        [{ $expr: { $eq: ['$$USER_ROLES', []] } }, "'$$USER_ROLES' cannot be used in the filter of a task. It describes the connection, not the document."],
        [
            { $expr: { $in: ['admin', '$$USER_ROLES.role'] } },
            "'$$USER_ROLES' cannot be used in the filter of a task. It describes the connection, not the document.",
        ],
        [{ v: { $elemMatch: { $jsonSchema: {} } } }, "'$jsonSchema' cannot be used inside $elemMatch. Put it at the top level of the filter."],
        [
            { v: { $not: { $elemMatch: { a: 1, $nor: [{ $jsonSchema: { maxProperties: 3 } }] } } } },
            "'$jsonSchema' cannot be used inside $elemMatch. Put it at the top level of the filter.",
        ],
        [
            { v: { $all: [{ $elemMatch: { w: { $elemMatch: { $jsonSchema: {} } } } }] } },
            "'$jsonSchema' cannot be used inside $elemMatch. Put it at the top level of the filter.",
        ],
        [{ $expr: { status: 'paid' } }, "{ status: 'paid' } inside $expr would always be true. A query belongs next to $expr, not into it."],
        [
            { $expr: { $or: [{ $gt: ['$n', 7] }, { $and: [{ status: 'paid' }] }] } },
            "{ status: 'paid' } inside $expr would always be true. A query belongs next to $expr, not into it.",
        ],
        [{ $expr: { $not: { n: { $gt: 7 } } } }, "{ n: { '$gt': 7 } } inside $expr would always be true. A query belongs next to $expr, not into it."],
        [{ $and: [{ $expr: 'status' }] }, "'status' inside $expr would always be true. A query belongs next to $expr, not into it."],
        [{ $expr: { $not: [['$paid']] } }, "[ '$paid' ] inside $expr would always be true. A query belongs next to $expr, not into it."],
    ])('refuses %j', (filter, reason) => {
        expect(getError(filter)).toBe(`Task 'orders': Invalid filter. ${reason}`);
    });

    it.each<[string, string, string, Document]>([
        ['$$NOW', 'dueAt', '/^\\$\\$NOW$/', { dueAt: { $lte: '$$NOW' } }],
        ['$budget', 'spent', '/^\\$budget$/', { spent: '$budget' }],
        ['$a', 'code', '/^\\$a$/', { code: { $in: ['x', '$a'] } }],
        ['$a', 'item.code', '/^\\$a$/', { item: { code: ['$a'] } }],
        ['$a', 'code', '/^\\$a$/', { $nor: [{ items: { $elemMatch: { code: { $not: { $eq: '$a' } } } } }] }],
        ['$', 'code', '/^\\$$/', { code: '$' }],
        ['$u.s/d (x)', 'currency', '/^\\$u\\.s\\/d \\(x\\)$/', { currency: '$u.s/d (x)' }],
    ])('refuses the text %j for %j and says how to write both meanings', (text, field, pattern, filter) => {
        expect(getError(filter)).toBe(
            `Task 'orders': Invalid filter. The text '${text}' for '${field}' is not a field or a variable in a query. ` +
                `To compare with a field or a variable, use an expression, such as { $expr: { $lte: ['$dueAt', '$$NOW'] } }. ` +
                `To match the text itself, use a regular expression: { '${field}': ${pattern} } or { '${field}': { $not: ${pattern} } }. ` +
                `You can also put it into $in, $nin and $all.`,
        );
    });

    it.each<[string, string, Document]>([
        ['$literal', 'status', { status: { $eq: { $literal: 'paid' } } }],
        ['$literal', 'currency', { currency: { $eq: { $literal: '$usd' } } }],
        ['$toDate', 'at', { at: { $exists: true, $gt: { $toDate: '2001-01-01' } } }],
        ['$abs', 'n', { $or: [{ n: { $not: { $lte: { $abs: -3 } } } }] }],
        ['$literal', 'status', { items: { $elemMatch: { status: { $in: ['new', { $literal: 'paid' }] } } } }],
        ['$date', 'at', { at: { $nin: [{ $date: '2001-01-01' }] } }],
        ['$gt', 'address.zip', { address: { zip: { $gt: 1 } } }],
        ['$gt', 'address.zip', { address: { $eq: { zip: { $gt: 1 } } } }],
        ['$in', 'address.country', { $nor: [{ address: { country: { $in: ['XX'] } } }] }],
        ['$literal', 'owner.type', { owner: { type: { $literal: 'shop' } } }],
        ['$exists', 'a.b', { a: { b: [{ $exists: true }] } }],
        ['$gt', 'size', { size: { w: 1, $gt: 2 } }],
        ['$gt', 'product.price', { items: { $elemMatch: { product: { price: { $gt: 5 } } } } }],
        ['$gt', 'items.price', { items: { $elemMatch: { $eq: { price: { $gt: 5 } } } } }],
        ['$gt', 'items.price', { items: { $all: [{ price: { $gt: 5 } }] } }],
        ['$literal', 'tags', { tags: { $all: ['new', { $literal: 'paid' }] } }],
        ['$in', 'owners.$id', { owners: { $elemMatch: { $ref: 'users', $id: { $in: [5, 6] } } } }],
    ])('refuses the operator %j in the place of a value of %j', (operator, field, filter) => {
        expect(getError(filter)).toBe(
            `Task 'orders': Invalid filter. '${field}' is compared with the object { ${operator}: ... }, because a query knows only plain values here. ` +
                `Write the value itself. If ${operator} is a condition, put it directly on the field: { '${field}': { ${operator}: ... } }. ` +
                `An expression belongs inside $expr.`,
        );
    });

    it.each<[unknown]>([
        [undefined],
        [{ owner: { $eq: { $ref: 'users', $id: 5, $db: 'app' } } }],
        [{ owner: { $in: [{ $ref: 'users', $id: 5 }] } }],
        [{ size: { $gte: { w: 1, h: 2 } } }],
        [{ size: { w: 1, h: { cm: 2 } } }],
        [{ order: { owner: { $ref: 'users', $id: 5 } } }],
        [{ items: { $elemMatch: { price: { $gt: 1 }, $or: [{ a: { $gt: 1 } }, { b: 1 }] } } }],
        [{ items: { $not: { $elemMatch: { $or: [{ price: { $gt: 1 } }] } } } }],
        [{ items: { $all: [{ $elemMatch: { price: { $gt: 1 } } }] } }],
        [{ owners: { $elemMatch: { name: { $gt: 'a' }, $nor: [{ $id: 5 }] } } }],
        [{ owners: { $elemMatch: { $id: 5, name: { $gt: 'a' } } } }],
        [{ place: { $geoWithin: { $centerSphere: [[1, 1], 1] } } }],
        [{ place: { $not: { $geoIntersects: { $geometry: { type: 'Point', coordinates: [1, 1] } } } } }],
        [{ address: { $cache: { $size: 1 }, toBSON: () => ({ city: 'Praha' }) } }],
        [{}],
        [Object.create(null)],
        [{ $expr: { $eq: ['$a', '$b'] } }],
        [{ $expr: { $eq: ['$a', { $literal: { $rand: '$$USER_ROLES' } }] } }],
        [{ $expr: { $gt: ['$rand', 5] } }],
        [{ $expr: { $and: ['$paid', { $or: [] }, { $not: ['$$ROOT.free'] }, { $not: '$free' }, { $eq: [{ status: 'paid' }, '$last'] }, {}, true, 1, null] } }],
        [{ $expr: { $literal: true } }],
        [{ price: { $regex: '$', $options: 'i' } }],
        [{ $comment: '$a', $jsonSchema: { properties: { price: { enum: ['$5'] } } } }],
        [{ $or: [{ $jsonSchema: {} }, { $nor: [{ $and: [{ $jsonSchema: { required: ['v'] } }] }] }] }],
        [{ 'owner.$id': 5 }],
        [{ at: new Date(), code: /^\$/ }],
    ])('accepts %j', (filter) => {
        expect(getError(filter)).toBeNull();
    });
});

describe('toChangeStreamFilter', () => {
    const EXPRESSION = { $expr: { $lte: ['$dueAt', '$$NOW'] } };

    it.each<[Document, Document]>([
        [{ status: 'paid', ...EXPRESSION }, { 'fullDocument.status': 'paid' }],
        [{ $and: [{ a: 1 }, EXPRESSION] }, { $and: [{ 'fullDocument.a': 1 }, {}] }],
        [{ a: 1, $or: [{ b: 1 }, EXPRESSION] }, { 'fullDocument.a': 1 }],
        [{ a: 1, $nor: [{ $or: [{ b: 1 }, EXPRESSION] }] }, { 'fullDocument.a': 1 }],
        [EXPRESSION, {}],
        [{ $and: [EXPRESSION, { $and: [EXPRESSION] }] }, {}],
    ])('leaves the expressions of %j to the planning', (filter, expected) => {
        expect(toChangeStreamFilter(filter)).toEqual(expected);
    });

    it.each<[Document]>([
        [{ tags: { $elemMatch: { $all: [1, 5] } } }],
        [{ tags: { $not: { $elemMatch: { $gt: 1 } } } }],
        [{ items: { $elemMatch: { tags: { $elemMatch: { $gt: 1 } } } } }],
        [{ items: { $all: [{ $elemMatch: { $gt: 1 } }] } }],
        [{ $or: [{ b: 1 }, { items: { $elemMatch: { $or: [{ tags: { $elemMatch: { $gt: 1 } } }] } } }] }],
    ])('leaves the $elemMatch on plain values of %j to the planning', (filter) => {
        expect(toChangeStreamFilter({ a: 1, ...filter })).toEqual({ 'fullDocument.a': 1 });
    });

    it('keeps an $elemMatch on documents, and does not change values', () => {
        const at = new Date();
        const filter = { at, code: /a/i, items: { $elemMatch: { $or: [{ sku: 'a' }, { n: { $gt: 1 } }] } } };
        expect(toChangeStreamFilter(filter)).toEqual({ 'fullDocument.at': at, 'fullDocument.code': /a/i, 'fullDocument.items': filter.items });
    });
});

describe('dependsOnTime', () => {
    it.each<[Document | undefined, boolean]>([
        [undefined, false],
        [{ a: 1, $expr: { $gt: ['$a', '$b'] } }, false],
        [{ $expr: { $eq: ['$a', { $literal: '$$NOW' }] } }, false],
        [{ $expr: { $lte: ['$dueAt', '$$NOW'] } }, true],
        [{ $nor: [{ a: 1 }, { $and: [{ $expr: { $lte: ['$dueAt', '$$CLUSTER_TIME'] } }] }] }, true],
        [{ $expr: { $lte: ['$dueAt', { $currentDate: {} }] } }, true],
    ])('%j: %j', (filter, expected) => {
        expect(dependsOnTime(filter)).toBe(expected);
    });
});

describe('Filters that only MongoDB can check', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let source: Collection<Document & { _id: number }>;
    let tasks: Collection;
    let errors: string[];

    const register = (task: string, filter: Document) => mongodash.reactiveTask({ task, collection: 'items', debounce: 0, filter, handler: async () => {} });
    const waitForRecord = (task: string, sourceDocId: number) =>
        waitUntil(() => tasks.findOne({ task, sourceDocId }), { timeoutMs: 20000, message: `${task} ${sourceDocId}` });

    beforeEach(async () => {
        errors = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency: 0, onInfo: () => {} });
        mongodash = instance.mongodash;
        mongodash._scheduler.updateInternalOptions({ minBatchIntervalMs: 10, lockHeartbeatMs: 100 });
        source = mongodash.getCollection('items') as any;
        tasks = mongodash.getCollection('items_tasks');
    });
    afterEach(async () => {
        sandbox.restore();
        await instance.cleanUpInstance();
    });

    it.each<[Document, RegExp]>([
        [{ n: { $foo: 1 } }, /unknown operator: \$foo/],
        [{ n: { $in: 5 } }, /\$in needs an array/],
        [{ n: { $expr: { $gt: ['$n', 1] } } }, /\$expr/],
        [{ '': 1 }, /./],
        [{ 'n.$x': 1 }, /'\$/],
        [{ $expr: { $foo: 1 } }, /Unrecognized expression '\$foo'/],
        [{ $expr: { $gt: ['$$x', 1] } }, /undefined variable: x/],
        [{ $expr: { $gt: [{ $meta: 'textScore' }, 1] } }, /text score/],
        [{ $jsonSchema: { foo: 1 } }, /foo/],
        [{ $and: [], $expr: { $gt: ['$n', 1] } }, /\$and.* must be a non-?empty array/],
    ])(
        'refuses %j at registration and keeps the other tasks running',
        async (filter, reason) => {
            await register('good', { n: 1 });
            const error: Error = await register('wrong', filter).then(
                () => new Error('accepted'),
                (e) => e,
            );
            expect(error.message).toMatch(/^Task 'wrong': MongoDB cannot run the filter: /);
            expect(error.message).toMatch(reason);
            await register('wrong', { n: 1 });

            await mongodash.startReactiveTasks();
            await source.insertOne({ _id: 1, n: 1 });

            await waitForRecord('good', 1);
            await waitForRecord('wrong', 1);
            expect(errors).toEqual([]);
        },
        30000,
    );

    it('checks the filter at the start when the database could not be asked at registration', async () => {
        const aggregate = sandbox.stub(source, 'aggregate').throws(new Error('connection closed'));
        await register('good', { n: 1 });
        await register('wrong', { n: { $foo: 1 } });
        expect(errors).toEqual([]);
        aggregate.restore();

        await mongodash.startReactiveTasks();
        await source.insertOne({ _id: 1, n: 1 });

        await waitForRecord('good', 1);
        expect(errors).toEqual([expect.stringMatching(/^Task 'wrong': MongoDB cannot run the filter: unknown operator: \$foo/)]);
    }, 30000);

    describe('the type of the collection', () => {
        const registerOn = (collection: string) => mongodash.reactiveTask({ task: collection, collection, handler: async () => {} });
        const stubListCollections = (error: Error) =>
            sandbox.stub(require('mongodb').Db.prototype, 'listCollections').returns({ toArray: () => Promise.reject(error) } as any);

        it.each<[string, Document, string]>([
            ['a view', { viewOn: 'items', pipeline: [] }, 'a view'],
            ['a time-series collection', { timeseries: { timeField: 'at' } }, "a collection of the type 'timeseries'"],
        ])('refuses %s, because MongoDB does not report its changes', async (_, options, kind) => {
            await mongodash.getMongoClient().db().createCollection('special', options);

            await expect(registerOn('special')).rejects.toThrow(`Task 'special': 'special' is ${kind}. MongoDB does not report changes of it`);
        });

        it('accepts a collection that does not exist yet, and one whose type the user must not read', async () => {
            await registerOn('missing');
            stubListCollections(Object.assign(new Error('not authorized'), { code: 13 }));
            await registerOn('unknown');
            await mongodash.startReactiveTasks();
            expect((mongodash._scheduler as any).registry.hasSkippedChecks).toBe(false);
        });

        it('checks the type at the start when the database could not be asked at registration', async () => {
            await mongodash.getMongoClient().db().createCollection('special', { viewOn: 'items', pipeline: [] });
            const listCollections = stubListCollections(new Error('timed out'));
            await registerOn('special');
            expect(errors).toEqual([]);
            listCollections.restore();

            await mongodash.startReactiveTasks();
            expect(errors).toEqual([expect.stringMatching(/^Task 'special': 'special' is a view\./)]);
        });
    });

    it('refuses a watchProjection that MongoDB cannot run', async () => {
        const registration = mongodash.reactiveTask({
            task: 'wrong',
            collection: 'items',
            watchProjection: { total: { $summ: '$n' } },
            handler: async () => {},
        });
        await expect(registration).rejects.toThrow(/^Task 'wrong': MongoDB cannot run the watchProjection: .*\$summ/);
    });

    it('accepts a pattern with a flag that find() ignores', async () => {
        await register('global', { s: /^a/g });
        await register('nested', { $expr: { $regexMatch: { input: '$s', regex: /^a/gi } }, s: { $type: 'string' } });
        await mongodash.startReactiveTasks();
        await source.insertMany([
            { _id: 1, s: 'abc' },
            { _id: 2, s: 'bcd' },
        ]);

        await waitForRecord('global', 1);
        await waitForRecord('nested', 1);
        expect(await tasks.countDocuments({ sourceDocId: 2 })).toBe(0);
        expect(errors).toEqual([]);
    }, 30000);

    it.each<[string, (call: number) => Error | undefined]>([
        ['the first check is interrupted', (call) => (call % 3 === 1 ? Object.assign(new Error('interrupted'), { code: 11601 }) : undefined)],
        ['the connection is lost at the third check', (call) => new Error(call % 3 === 0 ? 'connect ECONNREFUSED' : 'interrupted')],
        ['the server refuses everything', () => Object.assign(new Error('not authorized'), { code: 13 })],
    ])('accepts a filter when %s', async (_, getError) => {
        const { aggregate } = source;
        let call = 0;
        sandbox.stub(source, 'aggregate').callsFake(((...args: [Document[]]) => {
            const error = getError(++call);
            if (error) throw error;
            return aggregate.apply(source, args);
        }) as any);

        await register('good', { n: 1 });

        expect(mongodash._scheduler.getRegistry().getTask('good')).toBeDefined();
    });

    it('checks a registration that nobody awaited before the start', async () => {
        await register('good', { n: 1 });
        const refused = expect(register('wrong', { n: { $foo: 1 } })).rejects.toThrow(/unknown operator/);
        await mongodash.startReactiveTasks();
        await refused;
        await source.insertOne({ _id: 1, n: 1 });

        await waitForRecord('good', 1);
        expect(errors).toEqual([]);
    }, 30000);

    it.each(['$changeStream', '$unionWith'])(
        'refuses a filter that MongoDB refuses only in %s',
        async (stageName) => {
            const failOnFilter = (pipeline: Document[]) => {
                const stage = pipeline.find((item) => item[stageName]);
                const used = stageName === '$changeStream' ? pipeline : stage;
                if (stage && JSON.stringify(used).includes('new syntax')) {
                    throw Object.assign(new Error(`${stageName} refuses this`), { code: 2 });
                }
            };
            const { aggregate } = source;
            sandbox.stub(source, 'aggregate').callsFake(((pipeline: Document[], ...rest: []) => {
                failOnFilter(pipeline);
                return aggregate.call(source, pipeline, ...rest);
            }) as any);
            const db = Object.getPrototypeOf(mongodash.getMongoClient().db());
            const { command } = db;
            sandbox.stub(db, 'command').callsFake(async function (this: unknown, description: Document, ...rest: unknown[]) {
                failOnFilter(description.pipeline ?? []);
                return command.call(this, description, ...rest);
            } as any);

            await register('good', { status: 'paid' });
            await expect(register('wrong', { status: 'new syntax' })).rejects.toThrow(`Task 'wrong': MongoDB cannot run the filter: ${stageName} refuses this`);
        },
        30000,
    );

    it.each<[Document, (pattern: RegExp) => Document]>([
        [{ currency: '$u.s' }, (pattern) => ({ currency: pattern })],
        [{ currency: { $ne: '$u.s' } }, (pattern) => ({ currency: { $not: pattern } })],
        [{ currency: { $in: ['eur', '$u.s'] } }, (pattern) => ({ currency: { $in: ['eur', pattern] } })],
        [{ currency: { $nin: ['$u.s'] } }, (pattern) => ({ currency: { $nin: [pattern] } })],
        [{ tags: '$u.s' }, (pattern) => ({ tags: pattern })],
        [{ tags: { $all: ['x', '$u.s'] } }, (pattern) => ({ tags: { $all: ['x', pattern] } })],
        [{ owner: { code: '$u.s' } }, (pattern) => ({ 'owner.code': pattern })],
    ])('advises a regular expression that selects what find() selects with %j', async (refused, followAdvice) => {
        await source.insertMany([
            { _id: 1, currency: '$u.s', tags: ['$u.s', 'x'], owner: { code: '$u.s' } },
            { _id: 2, currency: '$uxs', tags: ['$uxs', 'x'], owner: { code: '$u.s.' } },
            { _id: 3, currency: 'eur' },
            { _id: 4 },
        ]);
        const select = async (filter: Document) => (await source.find(filter).sort({ _id: 1 }).toArray()).map(({ _id }) => _id);
        const error: Error = await register('refused', refused).then(
            () => new Error('accepted'),
            (e) => e,
        );
        const [, pattern] = /use a regular expression: \{ '[\w.]+': \/(.+?)\/ \} or/.exec(error.message)!;
        const advised = followAdvice(new RegExp(pattern));

        await register('advised', advised);
        expect(await select(advised)).toEqual(await select(refused));
    });

    const nest = (depth: number, wrap: (filter: Document) => Document, filter: Document): Document =>
        depth === 0 ? filter : nest(depth - 1, wrap, wrap(filter));

    it.each<[string, number[], (filter: Document) => Document, Document]>([
        ['$and', [95, 96, 97, 98], (filter) => ({ $and: [filter] }), { n: 1 }],
        ['$or and $and around an expression', [15, 16, 17, 18, 25], (filter) => ({ $or: [{ x: 1 }, { y: 1, $and: [filter] }] }), { $expr: { $eq: ['$n', 1] } }],
    ])(
        'refuses a filter that is nested deeper than MongoDB allows in the planning: %s',
        async (_, depths, wrap, innermost) => {
            const accepted: string[] = [];
            for (const depth of depths) {
                const task = `depth ${depth}`;
                await register(task, nest(depth, wrap, innermost)).then(
                    () => accepted.push(task),
                    (error) => expect(error.message).toMatch(/^Task 'depth \d+': MongoDB cannot run the filter: .*exceeds maximum nested object depth/),
                );
            }
            expect(accepted).not.toHaveLength(0);
            expect(accepted).not.toHaveLength(depths.length);
            await mongodash.startReactiveTasks();
            await source.insertOne({ _id: 1, n: 1, y: 1 });

            for (const task of accepted) await waitForRecord(task, 1);
            expect(errors).toEqual([]);
        },
        60000,
    );

    it('keeps planning after events without the document when the expression needs a field', async () => {
        await register('tagged', { $expr: { $in: ['a', '$tags'] } });
        await mongodash.startReactiveTasks();
        await source.insertMany([1, 2].map((_id) => ({ _id, tags: ['a'] })));
        await waitForRecord('tagged', 2);

        await source.bulkWrite([
            { deleteOne: { filter: { _id: 1 } } },
            { updateOne: { filter: { _id: 2 }, update: { $set: { n: 1 } } } },
            { deleteOne: { filter: { _id: 2 } } },
        ]);
        await source.insertOne({ _id: 3, tags: ['a'] });

        await waitForRecord('tagged', 3);
        expect(errors).toEqual([]);
    }, 30000);
});

describe('The stored filter', () => {
    let instance: ReturnType<typeof getNewInstance>;
    afterEach(() => instance.cleanUpInstance());

    const _id = new ObjectId();
    const at = new Date();
    const createFilter = (flags = ''): Document => ({
        _id,
        at,
        code: new RegExp('a', flags),
        n: { $lt: Long.fromNumber(5) },
        price: Decimal128.fromString('1.5'),
    });

    async function insertDocument(document: Document) {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false }, { keepDatabase: true });
        await instance.mongodash.getCollection('items').insertOne(document);
        await instance.cleanUpInstance();
    }

    async function countScans(filter: Document, isFirstStart = false): Promise<number> {
        const infos: string[] = [];
        instance = getNewInstance();
        await instance.initInstance(
            { runCronTasks: false, reactiveTaskConcurrency: 0, onInfo: ({ message }) => infos.push(message) },
            { keepDatabase: !isFirstStart },
        );
        const source = instance.mongodash.getCollection('items');
        const aggregate = jest.spyOn(source, 'aggregate');
        await instance.mongodash.reactiveTask({ task: 'task', collection: 'items', filter, handler: async () => {} });
        await instance.mongodash.startReactiveTasks();
        await waitForScan(infos);
        await instance.cleanUpInstance();
        return aggregate.mock.calls.filter(([pipeline]) => isScan(pipeline)).length;
    }

    it('is the same after a restart, unless a flag of its regular expression changed', async () => {
        expect(await countScans(createFilter(), true)).toBe(1);
        expect(await countScans(createFilter())).toBe(0);
        await insertDocument({ _id, at, code: 'A', n: 1, price: Decimal128.fromString('1.5') });
        expect(await countScans(createFilter('i'))).toBe(1);
        expect(await countScans(createFilter('i'))).toBe(0);
    }, 60000);
});
