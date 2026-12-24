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
        await expect(mongodash.retryReactiveTasks(query)).rejects.toThrow(message);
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

    describe.each(['task', 'status', 'errorMessage', 'hasError', '_id', 'sourceDocFilter'])('with a blank %s', (field) => {
        it.each(['', null])('lists and counts everything but refuses the retry (%j)', async (value) => {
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
        [['completed', undefined], 'undefined'],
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

    describe('with an undefined field', () => {
        const retryFromDashboard = (filter: object) => new mongodash.OperationalTaskController(mongodash._scheduler).retryReactiveTasks(filter);

        it.each(['task', 'status', 'errorMessage', 'hasError', 'sourceDocFilter'])('selects as if %s was left out', async (field) => {
            await expectSelected({ [field]: undefined }, everything);
            runs = [];
            if (field !== 'task') await expectSelected({ task: 'charge', [field]: undefined }, charges);
        });

        it.each(['task', 'collection', 'status', 'errorMessage', 'hasError'])('retries from the dashboard as if %s was left out', async (field) => {
            const filter = field === 'task' ? { collection: 'orders' } : { task: 'charge' };
            expect(await retryFromDashboard({ ...filter, [field]: undefined })).toEqual({ modifiedCount: charges.length });
            await finished();
            expect(runs.sort()).toEqual([...charges].sort());
        });

        it('lists and counts everything for an undefined record id but refuses the retry', async () => {
            await expectListed({ task: 'charge', _id: undefined }, charges);
            await expectRefused({ task: 'charge', _id: undefined }, 'Empty field: _id.');
            await expectRefused({ _id: undefined }, 'Empty field: _id.');
        });

        it.each(['_id', 'sourceDocId'])('refuses the retry from the dashboard when %s is undefined', async (field) => {
            await expect(retryFromDashboard({ task: 'charge', [field]: undefined })).rejects.toThrow(`Empty field: ${field}.`);
            expect(await allCompleted()).toBe(true);
        });
    });

    it('lists and counts everything for a null source document id but refuses the retry', async () => {
        await expectListed({ task: 'charge', sourceDocFilter: { _id: null } }, charges);
        await expectRefused({ task: 'charge', sourceDocFilter: { _id: null } }, 'sourceDocFilter._id must not be null');
    });

    it('lists and counts everything for an undefined source document id but refuses the retry', async () => {
        await expectListed({ task: 'charge', sourceDocFilter: { _id: undefined } }, charges);
        await expectRefused({ task: 'charge', sourceDocFilter: { _id: undefined } }, 'Empty field: sourceDocFilter._id.');
        await expectRefused({ sourceDocFilter: { _id: undefined } }, 'Empty field: sourceDocFilter._id.');
        await expectRefused({ task: 'charge', sourceDocFilter: { _id: undefined, region: 'EU' } }, 'Empty field: sourceDocFilter._id.');
    });

    it.each([0, false, 5, 'a', []])('refuses to retry by the source filter %j', async (sourceDocFilter) => {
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
