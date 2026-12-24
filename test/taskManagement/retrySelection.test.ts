import { ObjectId } from 'mongodb';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';

describe('tasks selected by retryReactiveTasks, getReactiveTasks and countReactiveTasks', () => {
    const objectId = new ObjectId();
    const orderIds = [0, '', false, 1, 'a', objectId];
    const charges = orderIds.map((id) => `charge/${id}`);
    const everything = [...charges, 'email/u1', 'email/u2'];

    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let runs: string[];

    const allCompleted = async () => {
        const counts = ['orders_tasks', 'users_tasks'].map((name) => mongodash.getCollection(name).countDocuments({ status: 'completed' }));
        return (await Promise.all(counts)).reduce((sum, count) => sum + count, 0) === everything.length;
    };
    const finished = () => waitUntil(allCompleted, { intervalMs: 10 });

    beforeAll(async () => {
        instance = getNewInstance();
        mongodash = instance.mongodash;
        runs = [];
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10 });

        for (const [task, collection] of [
            ['charge', 'orders'],
            ['email', 'users'],
        ]) {
            const handler = async ({ docId }: { docId: unknown }) => void runs.push(`${task}/${docId}`);
            await mongodash.reactiveTask({ task, collection, debounce: 0, handler });
        }
        await mongodash.getCollection('orders').insertMany(orderIds.map((_id) => ({ _id, region: 'EU' })) as any[]);
        await mongodash.getCollection('users').insertMany([{ _id: 'u1' }, { _id: 'u2' }] as any[]);
        await mongodash.startReactiveTasks();
        await finished();
    });

    beforeEach(() => {
        runs = [];
    });

    afterAll(() => instance.cleanUpInstance());

    const expectListed = async (query: any, expected: string[]) => {
        expect(await mongodash.countReactiveTasks(query)).toBe(expected.length);
        const { items, total } = await mongodash.getReactiveTasks(query);
        expect(total).toBe(expected.length);
        expect(items.map(({ task, sourceDocId }) => `${task}/${sourceDocId}`).sort()).toEqual([...expected].sort());
    };

    const expectRetried = async (query: any, expected: string[]) => {
        expect(await mongodash.retryReactiveTasks(query)).toEqual({ modifiedCount: expected.length });
        await finished();
        expect(runs.sort()).toEqual([...expected].sort());
    };

    const expectSelected = async (query: any, expected: string[]) => {
        await expectListed(query, expected);
        await expectRetried(query, expected);
    };

    const expectRefused = async (query: any, message: string) => {
        await expect(mongodash.retryReactiveTasks(query)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining(message) });
        expect(await allCompleted()).toBe(true);
        expect(runs).toEqual([]);
    };

    it.each<[unknown, string[]]>([
        [0, ['charge/0']],
        ['', ['charge/']],
        [false, ['charge/false']],
        [1, ['charge/1']],
        [objectId, [`charge/${objectId}`]],
        [{ $in: [0, '', 'a'] }, ['charge/0', 'charge/', 'charge/a']],
    ])('uses the source document id %j as a filter', async (_id, expected) => {
        await expectSelected({ task: 'charge', sourceDocFilter: { _id } }, expected);
    });

    it('uses a falsy source document id together with other source fields', async () => {
        await expectRetried({ task: 'charge', sourceDocFilter: { _id: 0, region: 'EU' } }, ['charge/0']);
        runs = [];
        await expectRetried({ task: 'charge', sourceDocFilter: { _id: 0, region: 'US' } }, []);
    });

    it.each([{ _id: 0 }, { _id: false }, { status: [] }, { hasError: true }, { task: [] }])('selects nothing for %j', async (filter) => {
        await expectSelected({ task: 'charge', ...filter }, []);
    });

    it('selects everything without a filter', async () => {
        await expectSelected({}, everything);
    });

    it('uses a record id or a list of them as a filter', async () => {
        const [first, second] = await mongodash.getCollection('orders_tasks').find({}, { limit: 2 }).toArray();
        await expectSelected({ _id: first._id }, [`charge/${first.sourceDocId}`]);
        runs = [];
        await expectSelected({ _id: [first._id, String(second._id)] }, [`charge/${first.sourceDocId}`, `charge/${second.sourceDocId}`]);
    });

    it('uses a condition that is a getter of a class', async () => {
        class FirstCharge {
            task = 'charge';
            get sourceDocFilter() {
                return { _id: 0 };
            }
        }
        await expectSelected(new FirstCharge(), ['charge/0']);
    });

    it('uses a condition with its own toBSON(), also when one of its properties is undefined', async () => {
        class Region {
            cache = undefined;
            constructor(private readonly name: string) {}
            toBSON() {
                return this.name;
            }
        }
        await expectRetried({ task: 'charge', sourceDocFilter: { _id: 0, region: new Region('EU') } }, ['charge/0']);
    });

    it.each<[unknown, string]>([
        [undefined, 'The query must be an object'],
        ['charge', 'The query must be an object'],
        [['charge'], 'The query must be an object'],
        [{ stauts: 'failed' }, "Unknown field: stauts (did you mean 'status'?). Use only: task, _id, status, sourceDocFilter, errorMessage, hasError"],
        [{ task: 'charge', sourceDocId: 1 }, 'Unknown field: sourceDocId.'],
        [{ collection: 'users' }, 'Unknown field: collection.'],
        [{ _id: { $ne: 'x' } }, '_id must be an id or a list of ids'],
        [{ _id: [{ $ne: 'x' }] }, '_id must be an id or a list of ids'],
        [{ _id: ['x', undefined] }, 'Empty field: _id.1.'],
        [{ status: ['completed', undefined] }, 'Empty field: status.1.'],
        [{ sourceDocFilter: { customerId: undefined, region: 'EU' } }, 'Empty field: sourceDocFilter.customerId.'],
        [{ sourceDocFilter: { $or: [{ region: 'US' }, { customerId: { $eq: undefined } }] } }, 'Empty field: sourceDocFilter.$or.1.customerId.$eq.'],
        [{ sourceDocFilter: { customerId: { $in: new Array(1) } } }, 'Empty field: sourceDocFilter.customerId.$in.0.'],
    ])('refuses to retry by %j', async (query, message) => {
        await expectRefused(query, message);
    });

    const getId = () => 0;

    it.each<[string, unknown]>([
        ['_id', { _id: getId }],
        ['sourceDocFilter._id', { task: 'charge', sourceDocFilter: { _id: getId } }],
        ['sourceDocFilter.customerId.$in.0', { sourceDocFilter: { region: 'EU', customerId: { $in: [getId] } } }],
    ])('refuses a function as %s', async (path, query) => {
        await expectRefused(query, `'${path}' is [Function: getId], which cannot be sent to MongoDB. Write the value itself.`);
    });

    it('refuses an undefined condition also when it is a getter of a class', async () => {
        class ChargeQuery {
            task = 'charge';
            get status() {
                return undefined;
            }
        }
        await expectRefused(new ChargeQuery(), 'Empty field: status.');
    });

    it.each(['false', 0])('refuses hasError = %j', async (hasError) => {
        const error = { statusCode: 400, message: 'hasError must be true or false' };
        await expect(mongodash.getReactiveTasks({ hasError } as any)).rejects.toMatchObject(error);
        await expect(mongodash.countReactiveTasks({ hasError } as any)).rejects.toMatchObject(error);
        await expectRefused({ hasError }, error.message);
    });

    it('lists and counts everything without a query', async () => {
        expect(await mongodash.countReactiveTasks()).toBe(everything.length);
        expect(await mongodash.getReactiveTasks()).toMatchObject({ total: everything.length });
    });

    it.each([5, {}])('refuses errorMessage = %j', async (errorMessage) => {
        const error = { statusCode: 400, message: 'errorMessage must be a text or a RegExp' };
        await expect(mongodash.getReactiveTasks({ errorMessage } as any)).rejects.toMatchObject(error);
        await expect(mongodash.countReactiveTasks({ errorMessage } as any)).rejects.toMatchObject(error);
        await expectRefused({ errorMessage }, error.message);
    });

    describe.each(['task', 'status', 'errorMessage', 'hasError', '_id', 'sourceDocFilter'])('with a blank %s', (field) => {
        it.each(['', null, undefined])('lists and counts everything but refuses the retry (%j)', async (value) => {
            await expectListed({ [field]: value }, everything);
            await expectRefused({ [field]: value }, `Empty field: ${field}.`);
            if (field !== 'task') {
                await expectListed({ task: 'charge', [field]: value }, charges);
                await expectRefused({ task: 'charge', [field]: value }, `Empty field: ${field}.`);
            }
        });
    });

    it.each<[unknown, string]>([
        ['unknown', '"unknown"'],
        ['completed,failed', '"completed,failed"'],
        [['completed', 'Failed', 'done'], '"Failed", "done"'],
        [[''], '""'],
    ])('refuses the unknown status in %j', async (status, unknown) => {
        const query = { task: 'charge', status } as any;
        const error = { statusCode: 400, message: `Unknown status: ${unknown}. Use only: pending, processing, processing_dirty, completed, failed` };
        await expect(mongodash.getReactiveTasks(query)).rejects.toMatchObject(error);
        await expect(mongodash.countReactiveTasks(query)).rejects.toMatchObject(error);
        await expectRefused(query, error.message);
    });

    it('refuses an operator in place of a status', async () => {
        await expectRefused({ status: { $ne: 'pending' } }, 'Unknown status: {"$ne":"pending"}.');
    });

    it('lists and counts everything for a null source document id but refuses the retry', async () => {
        await expectListed({ task: 'charge', sourceDocFilter: { _id: null } }, charges);
        await expectRefused({ task: 'charge', sourceDocFilter: { _id: null } }, 'sourceDocFilter._id must not be null');
    });

    it('lists and counts everything for an undefined source document id but refuses the retry', async () => {
        await expectListed({ task: 'charge', sourceDocFilter: { _id: undefined } }, charges);
        await expectRefused({ task: 'charge', sourceDocFilter: { _id: undefined } }, 'Empty field: sourceDocFilter._id.');
    });

    it.each([0, false, 5, 'a', [], new Date(0)])('refuses to retry by the source filter %j', async (sourceDocFilter) => {
        await expectRefused({ task: 'charge', sourceDocFilter }, 'sourceDocFilter must be an object');
    });

    it.each(['task', 'status', 'errorMessage'])('lists everything for %s = false but never retries it', async (field) => {
        await expectListed({ [field]: false }, everything);
        await mongodash.retryReactiveTasks({ [field]: false } as any).catch(() => undefined);
        expect(await allCompleted()).toBe(true);
        expect(runs).toEqual([]);
    });

    it('counts each task once when a task name is repeated', async () => {
        await expectSelected({ task: ['charge', 'charge'] }, charges);
        runs = [];
        await expectRetried({ task: ['charge', 'email', 'charge'], sourceDocFilter: { region: 'EU' } }, charges);
    });
});
