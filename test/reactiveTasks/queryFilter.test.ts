import { Collection, Decimal128, Document, Long, ObjectId } from 'mongodb';
import { createSandbox } from 'sinon';
import { assertQueryFilter, dependsOnTime, toChangeStreamFilter } from '../../src/reactiveTasks/queryFilter';
import { getNewInstance, waitUntil } from '../testHelpers';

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
        [{ status: 'paid', $gt: ['$n', 5] }, "'$gt' does not start a query. An aggregation expression belongs inside $expr: { $expr: { $gt: ... } }."],
        [{ $and: [{ n: 1 }, { $gt: ['$n', 5] }] }, "'$gt' does not start a query. An aggregation expression belongs inside $expr: { $expr: { $gt: ... } }."],
        [{ $or: ['$paid', '$free'] }, '"$paid" is not a query. An aggregation expression belongs inside $expr.'],
        [[{ status: 'paid' }], '[{"status":"paid"}] is not a query. An aggregation expression belongs inside $expr.'],
        [{ $where: 'this.n > 1' }, "'$where' cannot be used in the filter of a task. Use $expr instead."],
        [{ $text: { $search: 'a' } }, "'$text' cannot be used in the filter of a task. Use $regex instead."],
        [{ place: { $near: [1, 1] } }, "'$near' cannot be used in the filter of a task. Use $geoWithin instead."],
        [{ $and: [{ place: { $nearSphere: [1, 1] } }] }, "'$nearSphere' cannot be used in the filter of a task. Use $geoWithin instead."],
        [{ $sampleRate: 0.5 }, "'$sampleRate' cannot be used in the filter of a task. It gives another result every time."],
        [{ $or: [{ $expr: { $lt: [{ $rand: {} }, 0.5] } }] }, "'$rand' cannot be used in the filter of a task. It gives another result every time."],
        [{ $expr: { $eq: ['$$USER_ROLES', []] } }, "'$$USER_ROLES' cannot be used in the filter of a task. It describes the connection, not the document."],
        [
            { $expr: { $in: ['admin', '$$USER_ROLES.role'] } },
            "'$$USER_ROLES' cannot be used in the filter of a task. It describes the connection, not the document.",
        ],
    ])('refuses %j', (filter, reason) => {
        expect(getError(filter)).toBe(`Task 'orders': Invalid filter. ${reason}`);
    });

    it.each<[string, string, Document]>([
        ['$$NOW', 'dueAt', { dueAt: { $lte: '$$NOW' } }],
        ['$budget', 'spent', { spent: '$budget' }],
        ['$a', 'code', { code: { $in: ['x', '$a'] } }],
        ['$a', 'item', { item: { code: ['$a'] } }],
        ['$a', 'items', { $nor: [{ items: { $elemMatch: { code: { $not: { $eq: '$a' } } } } }] }],
        ['$', 'code', { code: '$' }],
    ])('refuses the text %j for %j and says how to write both meanings', (text, field, filter) => {
        expect(getError(filter)).toBe(
            `Task 'orders': Invalid filter. The text '${text}' for '${field}' is not a field or a variable in a query. ` +
                `To compare with a field or a variable, use an expression, such as { $expr: { $lte: ['$dueAt', '$$NOW'] } }. ` +
                `To match the text itself, use { $expr: { $eq: ['$${field}', { $literal: '${text}' }] } }.`,
        );
    });

    it.each<[unknown]>([
        [undefined],
        [{}],
        [Object.create(null)],
        [{ $expr: { $eq: ['$a', '$b'] } }],
        [{ $expr: { $eq: ['$a', { $literal: { $rand: '$$USER_ROLES' } }] } }],
        [{ $expr: { $gt: ['$rand', 5] } }],
        [{ price: { $regex: '$', $options: 'i' } }],
        [{ $comment: '$a', $jsonSchema: { properties: { price: { enum: ['$5'] } } } }],
        [{ 'owner.$id': 5 }],
        [{ at: new Date(), code: /^\$/ }],
    ])('accepts %j', (filter) => {
        expect(getError(filter)).toBeNull();
    });
});

describe('toChangeStreamFilter', () => {
    const withDocument = (condition: Document) => ({ $and: [{ fullDocument: { $type: 'object' } }, condition] });
    const EXPRESSION = { $expr: { $lte: ['$dueAt', '$$NOW'] } };

    it.each<[Document, Document]>([
        [{ status: 'paid', ...EXPRESSION }, { 'fullDocument.status': 'paid' }],
        [{ $and: [{ a: 1 }, EXPRESSION] }, { $and: [{ 'fullDocument.a': 1 }, {}] }],
        [{ a: 1, $or: [{ b: 1 }, EXPRESSION] }, { 'fullDocument.a': 1 }],
        [{ a: 1, $nor: [{ $or: [{ b: 1 }, EXPRESSION] }] }, { 'fullDocument.a': 1 }],
        [EXPRESSION, {}],
    ])('leaves the expressions of %j to the planning', (filter, expected) => {
        expect(toChangeStreamFilter(filter)).toEqual(withDocument(expected));
    });

    it.each<[Document]>([
        [{ tags: { $elemMatch: { $all: [1, 5] } } }],
        [{ tags: { $not: { $elemMatch: { $gt: 1 } } } }],
        [{ items: { $elemMatch: { tags: { $elemMatch: { $gt: 1 } } } } }],
        [{ items: { $all: [{ $elemMatch: { $gt: 1 } }] } }],
        [{ $or: [{ b: 1 }, { items: { $elemMatch: { $or: [{ tags: { $elemMatch: { $gt: 1 } } }] } } }] }],
    ])('leaves the $elemMatch on plain values of %j to the planning', (filter) => {
        expect(toChangeStreamFilter({ a: 1, ...filter })).toEqual(withDocument({ 'fullDocument.a': 1 }));
    });

    it('keeps an $elemMatch on documents, and does not change values', () => {
        const at = new Date();
        const filter = { at, code: /a/i, items: { $elemMatch: { $or: [{ sku: 'a' }, { n: { $gt: 1 } }] } } };
        expect(toChangeStreamFilter(filter)).toEqual(withDocument({ 'fullDocument.at': at, 'fullDocument.code': /a/i, 'fullDocument.items': filter.items }));
    });
});

describe('dependsOnTime', () => {
    it.each<[Document | undefined, boolean]>([
        [undefined, false],
        [{ a: 1, $expr: { $gt: ['$a', '$b'] } }, false],
        [{ $expr: { $eq: ['$a', { $literal: '$$NOW' }] } }, false],
        [{ $expr: { $lte: ['$dueAt', '$$NOW'] } }, true],
        [{ $nor: [{ a: 1 }, { $and: [{ $expr: { $lte: ['$dueAt', '$$CLUSTER_TIME'] } }] }] }, true],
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
        [{ $and: 5 }, /array/],
        [{ $expr: { $foo: 1 } }, /Unrecognized expression '\$foo'/],
        [{ $expr: { $gt: ['$$x', 1] } }, /undefined variable: x/],
        [{ $expr: { $gt: [{ $meta: 'textScore' }, 1] } }, /text score/],
        [{ $jsonSchema: { foo: 1 } }, /foo/],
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
        await instance.initInstance({ runCronTasks: false }, true);
        await instance.mongodash.getCollection('items').insertOne(document);
        await instance.cleanUpInstance();
    }

    async function countScans(filter: Document, isFirstStart = false): Promise<number> {
        const infos: string[] = [];
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency: 0, onInfo: ({ message }) => infos.push(message) }, !isFirstStart);
        const source = instance.mongodash.getCollection('items');
        const aggregate = jest.spyOn(source, 'aggregate');
        await instance.mongodash.reactiveTask({ task: 'task', collection: 'items', filter, handler: async () => {} });
        await instance.mongodash.startReactiveTasks();
        await waitUntil(() => infos.includes('Reconciliation complete.'), { timeoutMs: 20000, message: 'the start is complete' });
        await instance.cleanUpInstance();
        return aggregate.mock.calls.filter(([pipeline]) => pipeline!.some((stage) => stage.$sort)).length;
    }

    it('is the same after a restart, unless a flag of its regular expression changed', async () => {
        expect(await countScans(createFilter(), true)).toBe(1);
        expect(await countScans(createFilter())).toBe(0);
        await insertDocument({ _id, at, code: 'A', n: 1, price: Decimal128.fromString('1.5') });
        expect(await countScans(createFilter('i'))).toBe(1);
        expect(await countScans(createFilter('i'))).toBe(0);
    }, 60000);
});
