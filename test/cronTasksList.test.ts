import * as assert from 'assert';
import { noop, times } from 'lodash';
import { Collection } from 'mongodb';
import { cronTask, getCollection, getCronTasksList, init, runCronTask, stopCronTasks } from '../src/index';

const { getConnectionString } = require('../tools/testingDatabase');

describe('cronTasksList', () => {
    let cronCollection: Collection;

    beforeAll(async () => {
        await init({
            uri: getConnectionString(),
            runCronTasks: false,
        });
        cronCollection = getCollection('cronTasks');
    });

    afterAll(async () => {
        await stopCronTasks();
    });

    beforeEach(async () => {
        await cronCollection.deleteMany({});
    });

    it('should return only locally registered tasks', async () => {
        // Register a local task
        await cronTask('local-task', '1m', async () => {});

        // Add a "dead" task in DB (not registered)
        await cronCollection.insertOne({
            _id: 'dead-task' as any,
            runSince: new Date(),
            runLog: [],
        });

        const result = await getCronTasksList({});
        assert.strictEqual(result.items.length, 1);
        assert.strictEqual(result.items[0]._id, 'local-task');
    });

    it('should still support filtering by text among local tasks', async () => {
        await cronTask('apple-task', '1m', async () => {});
        await cronTask('banana-task', '1m', async () => {});

        const result = await getCronTasksList({ filter: 'apple' });
        assert.strictEqual(result.items.length, 1);
        assert.strictEqual(result.items[0]._id, 'apple-task');
    });

    it('should correctly calculate task status and map item details', async () => {
        const failedTask = 'failed-task';
        const runningTask = 'running-task';
        const scheduledTask = 'scheduled-task';

        await cronTask(failedTask, '1m', async () => {});
        await cronTask(runningTask, '1m', async () => {});
        await cronTask(scheduledTask, '1m', async () => {});

        const now = new Date();
        await cronCollection.deleteMany({}); // clear what was inserted by cronTask calls
        await cronCollection.insertMany([
            {
                _id: failedTask as any,
                runSince: new Date(now.getTime() - 60000),
                runLog: [
                    {
                        startedAt: new Date(now.getTime() - 70000),
                        finishedAt: new Date(now.getTime() - 65000),
                        error: 'Something went wrong',
                    },
                ],
            },
            {
                _id: runningTask as any,
                runSince: new Date(now.getTime() - 10000),
                lockedTill: new Date(now.getTime() + 20000),
                runLog: [],
            },
            {
                _id: scheduledTask as any,
                runSince: new Date(now.getTime() + 30000),
                runImmediately: true,
                runLog: [],
            },
        ]);

        const { items } = await getCronTasksList({});

        const failedItem = items.find((i: any) => i._id === failedTask);
        assert.ok(failedItem, 'Failed item should be found');
        assert.strictEqual(failedItem.status, 'failed');
        assert.ok(failedItem.lastRun, 'Failed item should have lastRun');
        assert.strictEqual(failedItem.lastRun.error, 'Something went wrong');

        const runningItem = items.find((i: any) => i._id === runningTask);
        assert.ok(runningItem, 'Running item should be found');
        assert.strictEqual(runningItem.status, 'running');

        const scheduledItem = items.find((i: any) => i._id === scheduledTask);
        assert.ok(scheduledItem, 'Scheduled item should be found');
        assert.strictEqual(scheduledItem.status, 'scheduled');
    });

    it('should support pagination and sorting', async () => {
        const taskIds = ['task-a', 'task-b', 'task-c'];
        for (const id of taskIds) {
            await cronTask(id, '1m', async () => {});
        }

        const now = new Date();
        // Clear and force specific runSince dates
        await cronCollection.deleteMany({});
        await cronCollection.insertMany(
            taskIds.map((id, i) => ({
                _id: id as any,
                runSince: new Date(now.getTime() + i * 3600000),
                runLog: [],
            })),
        );

        // Test sorting by runSince
        const sorted = await getCronTasksList({
            sort: { field: 'nextRunAt' as any, direction: -1 },
        });
        assert.strictEqual(sorted.items[0]._id, 'task-c');

        // Test pagination
        const paged = await getCronTasksList({ limit: 1, skip: 1 });
        assert.strictEqual(paged.items.length, 1);
        assert.strictEqual(paged.total, 3);
    });

    it.each([1, -1] as const)('shows every task on one page when many tasks have the same time, direction %d', async (direction) => {
        const midnight = new Date('2100-01-01');
        const ids = times(30, (i) => `nightly-${direction}-${i}`);
        await Promise.all(ids.map((id) => cronTask(id, () => midnight, noop)));
        // With only a few records of other apps, the order comes from an index and is always the same.
        const otherTimes = [new Date('2000-01-01'), new Date('2200-01-01')];
        await cronCollection.insertMany(times(200, (i) => ({ _id: `other-app-${i}` as any, runSince: otherTimes[i % 2], runLog: [] })));

        const pages = await Promise.all([0, 10, 20].map((skip) => getCronTasksList({ limit: 10, skip, sort: { field: 'nextRunAt', direction } })));

        const listed = pages.flatMap(({ items }) => items.map(({ _id }) => _id));
        expect(listed.sort()).toEqual(ids.sort());
    });

    it.each(['nextRunAt', 'lastRun', 'lockedTill', 'runImmediately'] as const)('sorts by %s in both directions', async (field) => {
        const [first, second] = [`z-first-${field}`, `a-second-${field}`];
        await cronTask(first, '1m', noop);
        await cronTask(second, '1m', noop);
        await cronCollection.deleteMany({});
        const makeRecord = (_id: string, time: Date, runImmediately: boolean) => ({
            _id: _id as any,
            runSince: time,
            lockedTill: time,
            runImmediately,
            runLog: [{ startedAt: time, finishedAt: null, error: null }],
        });
        await cronCollection.insertMany([makeRecord(first, new Date('2020-01-01'), false), makeRecord(second, new Date('2020-01-02'), true)]);
        const list = async (direction: 1 | -1) => (await getCronTasksList({ sort: { field, direction } })).items.map(({ _id }) => _id);

        expect(await list(1)).toEqual([first, second]);
        expect(await list(-1)).toEqual([second, first]);
    });

    it.each(['status', 'isRegistered', 'runSince', 'constructor'])('refuses to sort by %s, which is no sortable field', async (field) => {
        await expect(getCronTasksList({ sort: { field: field as any, direction: 1 } })).rejects.toMatchObject({
            message: `Unknown sort field: "${field}". Use only: _id, nextRunAt, lastRun, lockedTill, runImmediately`,
            statusCode: 400,
        });
    });

    it('shows the last 5 runs, the newest one first', async () => {
        let run = 0;
        await cronTask(
            'often',
            () => new Date('2100-01-01'),
            async () => {
                run++;
                if (run % 2 === 0) throw new Error(`run ${run} failed`);
            },
        );
        for (let i = 0; i < 6; i++) await runCronTask('often').catch(noop);

        const [{ lastRuns, lastRun }] = (await getCronTasksList({ filter: 'often' })).items;

        expect(lastRuns.map(({ error }) => error)).toEqual(['Error: run 6 failed', null, 'Error: run 4 failed', null, 'Error: run 2 failed']);
        lastRuns.forEach(({ startedAt, finishedAt, durationMs }) => expect(durationMs).toBe(finishedAt!.getTime() - startedAt.getTime()));
        expect(lastRun).toEqual(lastRuns[0]);
    });

    it('shows no duration for a run that never finished, and no negative one', async () => {
        await cronTask('often killed', '1m', noop);
        const [earlier, later] = [new Date('2020-01-01'), new Date('2020-01-02')];
        const runLog = [null, earlier].map((finishedAt) => ({ startedAt: later, finishedAt, error: null }));
        await cronCollection.updateOne({ _id: 'often killed' as any }, { $set: { runLog } });

        const [{ lastRuns }] = (await getCronTasksList({ filter: 'often killed' })).items;

        expect(lastRuns).toMatchObject(runLog);
        expect(lastRuns.map(({ durationMs }) => durationMs)).toEqual([undefined, 0]);
    });
});
