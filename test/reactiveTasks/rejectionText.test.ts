import { noop } from 'lodash';
import { getNewInstance, waitUntil } from '../testHelpers';

jest.setTimeout(20_000);

describe('Reactive tasks - lastError of unusual rejections', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(async () => {
        instance = getNewInstance();
        instance.setOnError(noop);
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
        instance.mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1 });
    });
    afterEach(() => instance.cleanUpInstance());

    const circular: Record<string, unknown> = { code: 5 };
    circular.self = circular;

    it.each([
        ['a string', 'no stock', 'no stock'],
        ['a string that starts with "$"', '$10 is missing', '$10 is missing'],
        ['a number', 404, '404'],
        ['an object', { code: 5, detail: { id: 'a' } }, "{ code: 5, detail: { id: 'a' } }"],
        ['an object with a text message', { code: 5, message: 'no stock' }, 'no stock'],
        ['an object with an empty message', { code: 5, message: null }, '{ code: 5, message: null }'],
        ['a message that is an object', { message: { $toUpper: 'x' } }, "{ '$toUpper': 'x' }"],
        ['an error whose message is an object', Object.assign(new Error('text'), { message: { reason: 'no stock' } }), "{ reason: 'no stock' }"],
        ['a circular object', circular, '<ref *1> { code: 5, self: [Circular *1] }'],
        ['a bigint', BigInt(5), '5n'],
    ])('stores a readable text for %s', async (_, reason, text) => {
        const { mongodash } = instance;
        await mongodash.reactiveTask({
            task: 'rejecting',
            collection: 'rejecting',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 1 },
            handler: () => Promise.reject(reason),
        });
        await mongodash.getCollection<{ _id: string }>('rejecting').insertOne({ _id: 'doc' });
        await mongodash.startReactiveTasks();

        const record = await waitUntil(() => mongodash.getCollection('rejecting_tasks').findOne({ status: 'failed' }), { intervalMs: 10 });

        expect(record.lastError).toBe(text);
        expect(record.executionHistory[0].error).toBe(text);
    });
});
