import { Collection, Document, ObjectId } from 'mongodb';
import * as sinon from 'sinon';
import { inspect } from 'util';
import { getErrorText } from '../../src/reactiveTasks/getErrorText';
import { ReactiveTaskRetryStrategy } from '../../src/reactiveTasks/ReactiveTaskRetryStrategy';
import { getNewInstance, waitUntil } from '../testHelpers';

jest.setTimeout(30_000);

const MAX_LENGTH = 10_000;
const CUT_MARK = '... (cut)';

describe('getErrorText', () => {
    const throwing = (property: string | symbol) => Object.defineProperty({}, property, { enumerable: true, get: () => fail() });
    const fail = () => {
        throw new Error('cannot be read');
    };

    it.each([
        ['a string', 'x'.repeat(MAX_LENGTH + 1)],
        ['an error', new Error('x'.repeat(MAX_LENGTH + 1))],
        ['an object', Object.fromEntries(Array.from({ length: MAX_LENGTH }, (_, i) => [`key${i}`, i]))],
    ])('cuts the text of %s', (_, reason) => {
        const text = getErrorText(reason);

        expect(text).toHaveLength(MAX_LENGTH);
        expect(text.endsWith(CUT_MARK)).toBe(true);
    });

    it('keeps a text of exactly the maximum length', () => {
        expect(getErrorText('x'.repeat(MAX_LENGTH))).toBe('x'.repeat(MAX_LENGTH));
    });

    it.each([
        ['message', throwing('message')],
        ['util.inspect.custom', { [inspect.custom]: fail }],
        ['a revoked proxy', (({ proxy, revoke }) => (revoke(), proxy))(Proxy.revocable({}, {}))],
    ])('does not throw when it cannot read %s', (_, reason) => {
        expect(getErrorText(reason)).toBe('Unknown error');
    });

    it('does not call the getters of an object', () => {
        expect(getErrorText(throwing('detail'))).toBe('{ detail: [Getter] }');
    });

    class HttpFailure {
        constructor(
            public status: number,
            public error: Error,
        ) {}
    }
    const error = new TypeError('boom');

    it.each([
        ['in an object', { status: 500, error, last: true }, '{ status: 500, error: [TypeError: boom], last: true }'],
        ['in an array', { errors: [error, error] }, '{ errors: [ [TypeError: boom], [TypeError: boom] ] }'],
        ['in an instance of a class', new HttpFailure(500, error), 'HttpFailure { status: 500, error: [TypeError: boom] }'],
        ['without a message', Object.assign(new TypeError('text'), { message: null }), '[TypeError]'],
        ['as the message', { message: error }, '[TypeError: boom]'],
    ])('prints an error %s without its stack', (_, reason, text) => {
        expect(getErrorText(reason)).toBe(text);
    });

    it.each([
        ['a map', new Map([['error', error]])],
        ['a deep object', { a: { b: { c: { d: { e: error } } } } }],
        ['a custom format', { [inspect.custom]: () => error }],
    ])('never shows a stack, also in %s', (_, reason) => {
        expect(getErrorText(reason)).not.toMatch(/\n|\.ts|\s+at /);
    });

    it('stays on one line', () => {
        const long = { first: 'a'.repeat(60), second: 'b'.repeat(60), nested: { third: 'c'.repeat(60), list: [1, 2, 3, 4, 5, 6, 7, 8] } };

        expect(getErrorText(long)).toBe(
            `{ first: '${long.first}', second: '${long.second}', nested: { third: '${long.nested.third}', list: [ 1, 2, 3, 4, 5, 6, 7, 8 ] } }`,
        );
    });
});

describe('Reactive tasks - storing the outcome of a run', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let records: Collection<any>;
    let errors: any[];
    let runs: number;

    beforeEach(async () => {
        errors = [];
        runs = 0;
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => {}, visibilityTimeoutMs: 300 });
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        records = mongodash.getCollection('stored_tasks');
    });
    afterEach(async () => {
        sinon.restore();
        await instance.cleanUpInstance();
    });

    const waitForEnd = () => waitUntil(() => records.findOne({ status: { $in: ['completed', 'failed'] } }), { intervalMs: 10, timeoutMs: 20_000 });

    async function start(handler: () => Promise<void>, { maxAttempts = 5, record }: { maxAttempts?: number; record?: Document } = {}) {
        await mongodash.reactiveTask({
            task: 'stored',
            collection: 'stored',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts },
            handler: async () => {
                runs++;
                await handler();
            },
        });
        await mongodash.getCollection<{ _id: string }>('stored').insertOne({ _id: 'doc' });
        if (record) {
            const now = new Date();
            const common = { task: 'stored', sourceDocId: 'doc', status: 'pending', attempts: 0, nextRunAt: now, dueAt: now, createdAt: now, updatedAt: now };
            await records.insertOne({ ...common, lastObservedValues: { _id: 'doc' }, ...record });
        }
        await mongodash.startReactiveTasks();
    }

    it.each([
        ['a huge string', () => 'x'.repeat(3_500_000)],
        ['an error with a huge message', () => new Error('x'.repeat(3_500_000))],
    ])('ends the task after the last attempt when the handler rejects with %s', async (_, createReason) => {
        await start(() => Promise.reject(createReason()));

        const record = await waitForEnd();

        expect(record).toMatchObject({ status: 'failed', attempts: 5 });
        expect(record.lastError).toHaveLength(MAX_LENGTH);
        expect(record.executionHistory.map(({ error }: Document) => error)).toEqual(Array(5).fill(record.lastError));
        expect(runs).toBe(5);
    });

    it.each([
        ['an object that cannot be printed', () => ({ [inspect.custom]: () => JSON.parse('{') })],
        ['a message that cannot be read', () => Object.defineProperty({}, 'message', { get: () => JSON.parse('{') })],
        ['an error with a message that cannot be read', () => Object.defineProperty(new Error(), 'message', { get: () => JSON.parse('{') })],
        ['an object without a prototype', () => Object.assign(Object.create(null), { [inspect.custom]: () => JSON.parse('{') })],
    ])('ends the task after the last attempt when the handler rejects with %s', async (_, createReason) => {
        await start(() => Promise.reject(createReason()), { maxAttempts: 2 });

        expect(await waitForEnd()).toMatchObject({ status: 'failed', attempts: 2, lastError: 'Unknown error' });
        expect(runs).toBe(2);
    });

    describe('a history with many entries', () => {
        const finalize = (record: Document, error: Error, limit: number) => {
            const { ReactiveTaskRepository } = require('../../src/reactiveTasks/ReactiveTaskRepository');
            const strategy = new ReactiveTaskRetryStrategy({ type: 'fixed', interval: '1ms', maxAttempts: 1 });
            return new ReactiveTaskRepository(records).finalizeTask(record, strategy, error, 0, { durationMs: 1 }, limit);
        };

        it.each([
            [5, MAX_LENGTH],
            [100, MAX_LENGTH],
            [1_000, 1_000],
            [10_000, 100],
        ])('with a limit of %i keeps %i characters per entry, and the full record fits', async (limit, length) => {
            // Three bytes per character, the most that UTF-8 needs.
            const entry = { at: new Date(), status: 'failed', durationMs: 1, error: '€'.repeat(length) };
            const record = { _id: new ObjectId(), status: 'processing', attempts: 1, startedAt: new Date(), executionHistory: Array(limit).fill(entry) };
            await records.insertOne(record);

            expect(await finalize(record, new Error('€'.repeat(MAX_LENGTH + 1)), limit)).toBe(true);

            const { lastError, executionHistory } = await records.findOne({ _id: record._id });
            expect(lastError).toHaveLength(MAX_LENGTH);
            expect(executionHistory).toHaveLength(limit);
            expect(executionHistory[limit - 1].error).toHaveLength(length);
            expect(executionHistory[limit - 1].error.endsWith(CUT_MARK)).toBe(true);
        });
    });

    describe('when the server refuses the write', () => {
        const NOT_STORED = 'The result of the run could not be stored: ';
        const oversizedHistory = () => Array.from({ length: 4 }, () => ({ at: new Date(), status: 'failed', durationMs: 1, error: 'x'.repeat(4_190_000) }));

        it('marks the task as failed with a short error when the record is too large', async () => {
            await start(() => Promise.reject(new Error('y'.repeat(MAX_LENGTH))), { maxAttempts: 1, record: { executionHistory: oversizedHistory() } });

            const record = await waitForEnd();

            expect(record).toMatchObject({ status: 'failed', attempts: 1, nextRunAt: null, executionHistory: [] });
            expect(record.lastError).toMatch(new RegExp(`^${NOT_STORED}.*larger than`));
            expect(runs).toBe(1);
            expect(errors.map(({ message }) => message)).toEqual(['y'.repeat(MAX_LENGTH), expect.stringContaining('larger than')]);
        });

        it('retries as usual while attempts are left', async () => {
            await mongodash
                .getMongoClient()
                .db()
                .createCollection('stored_tasks', { validator: { lastError: { $ne: 'refused' } } });
            await start(() => Promise.reject(new Error('refused')), { maxAttempts: 3 });

            const record = await waitForEnd();

            expect(record).toMatchObject({ status: 'failed', attempts: 3 });
            expect(record.lastError).toBe(`${NOT_STORED}Document failed validation`);
            expect(runs).toBe(3);
        });

        it('keeps a successful run completed', async () => {
            await mongodash
                .getMongoClient()
                .db()
                .createCollection('stored_tasks', { validator: { 'executionHistory.status': { $ne: 'completed' } } });
            await start(async () => {});

            expect(await waitForEnd()).toMatchObject({ status: 'completed', attempts: 1, lastError: null, executionHistory: [] });
            expect(runs).toBe(1);
            expect(errors.map(({ message }) => message)).toEqual(['Document failed validation']);
        });

        it('stores the outcome with a history limit that the server does not accept', async () => {
            await mongodash.reactiveTask({
                task: 'other',
                collection: 'stored',
                debounce: 0,
                executionHistoryLimit: 2.5,
                handler: async () => {},
            });
            await start(async () => {});

            await waitUntil(async () => (await records.countDocuments({ status: 'completed' })) === 2, { intervalMs: 10 });
        });
    });

    it('does not write again after a lost connection', async () => {
        await start(async () => {}, {});
        await waitForEnd();
        const { MongoNetworkError } = require('mongodb');
        const { ReactiveTaskRepository } = require('../../src/reactiveTasks/ReactiveTaskRepository');
        const lost = new MongoNetworkError('connection lost');
        const updateOne = sinon.stub(records, 'updateOne').rejects(lost);
        const strategy = new ReactiveTaskRetryStrategy({ type: 'fixed', interval: '1ms', maxAttempts: 1 });

        await expect(new ReactiveTaskRepository(records).finalizeTask({ _id: 1, attempts: 1 }, strategy)).rejects.toBe(lost);

        expect(updateOne.callCount).toBe(1);
    });
});
