import { IncomingMessage, ServerResponse } from 'http';
import { ReactiveTaskRecord } from '../../src';
import { getNewInstance, Instance } from '../testHelpers';

describe('Lock bookkeeping of a reactive task in processing', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];

    beforeAll(async () => {
        instance = getNewInstance();
        mongodash = instance.mongodash;
        await instance.initInstance({ runCronTasks: false });
        await mongodash.reactiveTask({ collection: 'source', task: 'task', handler: async () => undefined });
        const record = { task: 'task', sourceDocId: 'doc', status: 'pending', attempts: 0, nextRunAt: new Date('2000-01-01'), lastObservedValues: { a: 1 } };
        await mongodash.getCollection('source_tasks').insertOne(record);

        const [{ repository, tasks }] = mongodash._scheduler.getRegistry().getAllEntries();
        await repository.findAndLockNextTask(Array.from(tasks.values()), { visibilityTimeoutMs: 60_000 });
    });

    afterAll(() => instance.cleanUpInstance());

    it('is part of the record type that getReactiveTasks returns', async () => {
        const { items } = await mongodash.getReactiveTasks({ task: 'task' });

        const record: ReactiveTaskRecord = items[0];
        expect(record.nextRunAtByServer?.value).toEqual(record.nextRunAt);
        expect(record.nextRunAtByServer?.serverTime).toBeInstanceOf(Date);
    });

    it('is not in the list of the dashboard', async () => {
        let body = '';
        const response = {
            getHeader: () => undefined,
            hasHeader: () => false,
            setHeader: () => undefined,
            end: (data: string) => (body = data),
        } as unknown as ServerResponse;
        await mongodash.serveDashboard({ url: '/api/reactive/list', method: 'GET' } as IncomingMessage, response);

        const { items } = JSON.parse(body);
        expect(items).toMatchObject([{ task: 'task', status: 'processing', nextRunAt: expect.any(String) }]);
        expect(items[0]).not.toHaveProperty('nextRunAtByServer');
        expect(items[0]).not.toHaveProperty('lastObservedValues');
    });
});
