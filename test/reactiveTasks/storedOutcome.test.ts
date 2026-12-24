import { noop } from 'lodash';
import { Collection, Document, ObjectId } from 'mongodb';
import * as sinon from 'sinon';
import { inspect } from 'util';
import { Script } from 'vm';
import { getErrorText } from '../../src/reactiveTasks/getErrorText';
import { ReactiveTaskRetryStrategy } from '../../src/reactiveTasks/ReactiveTaskRetryStrategy';
import { getNewInstance, waitUntil } from '../testHelpers';

jest.setTimeout(30_000);

const MAX_LENGTH = 10_000;
const CUT_MARK = '... (cut)';
const NOT_STORED = 'The result of the run could not be stored: ';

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

    class PaymentDeclined extends Error {}

    it.each([
        ['a refused connection', Object.assign(new Error(), { name: 'AggregateError', code: 'ECONNREFUSED' }), 'AggregateError (ECONNREFUSED)'],
        ['an own class', new PaymentDeclined(), 'PaymentDeclined'],
        ['an own name', Object.assign(new Error(), { name: 'Timeout' }), 'Timeout'],
        ['a code alone', Object.assign(new Error(), { code: 11000 }), 'Error (11000)'],
        ['a code that is not a text', Object.assign(new Error(), { code: {} }), 'Unknown error'],
        ['nothing at all', new Error(), 'Unknown error'],
    ])('names what an error without a message has: %s', (_, reason, text) => {
        expect(getErrorText(reason)).toBe(text);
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

    it.each([
        ['a map', () => new Map([['first', error]]), "Map(1) { 'first' => [TypeError: boom] }"],
        ['a map key', () => new Map([[error, 1]]), 'Map(1) { [TypeError: boom] => 1 }'],
        ['a set', () => new Set([error]), 'Set(1) { [TypeError: boom] }'],
        ['a map in a set', () => new Set([new Map([['first', error]])]), "Set(1) { Map(1) { 'first' => [TypeError: boom] } }"],
    ])('prints an error in %s without its stack and keeps the fields after it', (_, create, text) => {
        expect(getErrorText({ inner: create(), after: { status: 500 }, last: 'kept' })).toBe(`{ inner: ${text}, after: { status: 500 }, last: 'kept' }`);
    });

    it('shows no file or source line of a syntax error in evaluated code', () => {
        const compile = () => new Script('let secret = ;', { filename: '/app/private/rules.js' });
        const syntaxError = (() => {
            try {
                return compile();
            } catch (caught) {
                return caught as Error;
            }
        })();

        const text = getErrorText({ inner: new Map([['key', syntaxError]]), last: 1 });

        expect(text).toBe(`{ inner: Map(1) { 'key' => [SyntaxError: ${(syntaxError as Error).message}] }, last: 1 }`);
        expect(text).not.toMatch(/rules\.js|secret/);
    });

    it('replaces an object whose own format shows a stack', () => {
        class Wrapped {
            [inspect.custom]() {
                return error.stack;
            }
        }

        expect(getErrorText({ inner: new Wrapped(), last: 1 })).toBe('{ inner: [Wrapped], last: 1 }');
    });

    it.each([
        ['an array', () => Array.from({ length: 1_000_000 }, (_, i) => i), /^\[ 0, 1, .* 98, \.\.\. 999901 more items \]$/],
        ['a set', () => new Set(Array.from({ length: 1_000_000 }, (_, i) => i)), /^Set\(100\) \{ 0, 1, .* 99 \}$/],
        ['nested arrays', () => Array.from({ length: 100 }, () => Array.from({ length: 100 }, () => [error])), /\.\.\./],
    ])('reads only what it prints of %s', (_, create, text) => {
        const reason = create();
        const startedAt = process.hrtime.bigint();

        expect(getErrorText(reason)).toMatch(text);

        expect(Number(process.hrtime.bigint() - startedAt) / 1e6).toBeLessThan(1000);
    });

    it('replaces a function that carries an error', () => {
        const carrier = Object.assign(() => undefined, { failure: error });

        expect(getErrorText({ inner: carrier, plain: () => undefined, last: 1 })).toBe('{ inner: [Function], plain: [Function: plain], last: 1 }');
    });

    it('cuts the message of every nested error', () => {
        const huge = new Error('x'.repeat(3_500_000));
        const startedAt = process.hrtime.bigint();

        const text = getErrorText({ errors: Array(30).fill(huge) });

        expect(text).toHaveLength(MAX_LENGTH);
        expect(Number(process.hrtime.bigint() - startedAt) / 1e6).toBeLessThan(1000);
    });

    it('prints an object that contains itself', () => {
        const reason: Record<string, unknown> = { error };
        reason.self = reason;

        expect(getErrorText(reason)).toBe('<ref *1> { error: [TypeError: boom], self: [Circular *1] }');
    });

    it.each([0, 1])('does not cut a character in two (offset %i)', (offset) => {
        const text = getErrorText('x'.repeat(offset) + '😀'.repeat(MAX_LENGTH));

        expect(text.length).toBeGreaterThanOrEqual(MAX_LENGTH - 1);
        expect(text.length).toBeLessThanOrEqual(MAX_LENGTH);
        expect(Buffer.from(text).toString()).toBe(text);
        expect(text.endsWith(`😀${CUT_MARK}`)).toBe(true);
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
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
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
        const oversizedHistory = () => Array.from({ length: 4 }, () => ({ at: new Date(), status: 'failed', durationMs: 1, error: 'x'.repeat(4_190_000) }));

        it('marks the task as failed with a short error when the record is too large', async () => {
            await start(() => Promise.reject(new Error('y'.repeat(MAX_LENGTH))), { maxAttempts: 1, record: { executionHistory: oversizedHistory() } });

            const record = await waitForEnd();

            expect(record).toMatchObject({ status: 'failed', attempts: 1, nextRunAt: null, executionHistory: [] });
            expect(record).not.toHaveProperty('nextRunAtByServer');
            expect(record.lastError).toMatch(new RegExp(`^${NOT_STORED}.+`));
            expect(runs).toBe(1);
            expect(errors.map(({ code }) => code)).toEqual([undefined, expect.any(Number)]);
        });

        it('retries as usual while attempts are left', async () => {
            await mongodash
                .getMongoClient()
                .db()
                .createCollection('stored_tasks', { validator: { lastError: { $ne: 'refused' } } });
            await start(() => Promise.reject(new Error('refused')), { maxAttempts: 3 });

            const record = await waitForEnd();

            expect(record).toMatchObject({ status: 'failed', attempts: 3 });
            expect(record.lastError).toMatch(new RegExp(`^${NOT_STORED}.*Document failed validation`));
            expect(runs).toBe(3);
        });

        it('keeps a successful run completed', async () => {
            await mongodash
                .getMongoClient()
                .db()
                .createCollection('stored_tasks', { validator: { 'executionHistory.status': { $ne: 'completed' } } });
            await start(async () => {});

            const stored = { status: 'completed', attempts: 1, lastError: null, executionHistory: [], lastObservedValues: { _id: 'doc' } };
            expect(await waitForEnd()).toMatchObject(stored);
            expect(runs).toBe(1);
            expect(errors.map(({ code }) => code)).toEqual([121]);
        });

        it('leaves the outcome to the transaction of the handler', async () => {
            await mongodash
                .getMongoClient()
                .db()
                .createCollection('stored_tasks', { validator: { 'executionHistory.status': { $ne: 'completed' } } });
            const orders = await mongodash.getMongoClient().db().createCollection('orders');
            await mongodash.reactiveTask({
                task: 'stored',
                collection: 'stored',
                debounce: 0,
                retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 2 },
                handler: (context) =>
                    mongodash.withTransaction(async (session) => {
                        await orders.insertOne({}, { session });
                        await context.markCompleted({ session });
                    }),
            });
            await mongodash.getCollection<{ _id: string }>('stored').insertOne({ _id: 'doc' });
            await mongodash.startReactiveTasks();

            expect(await waitForEnd()).toMatchObject({ status: 'failed', attempts: 2, lastError: expect.stringContaining('Document failed validation') });
            expect(await orders.countDocuments()).toBe(0);
        });
    });

    describe('the second write', () => {
        const strategy = new ReactiveTaskRetryStrategy({ type: 'fixed', interval: '1ms', maxAttempts: 1 });
        const history = [{ at: new Date(), status: 'completed', durationMs: 1 }];
        let record: Document;

        beforeEach(async () => {
            record = { status: 'processing', attempts: 1, startedAt: new Date(), executionHistory: history };
            await records.insertOne({ _id: 'record', ...record });
        });

        function finalize(options?: Document) {
            const { ReactiveTaskRepository } = require('../../src/reactiveTasks/ReactiveTaskRepository');
            return new ReactiveTaskRepository(records, noop, noop).finalizeTask(
                { _id: 'record', ...record },
                strategy,
                new Error('handler failed'),
                0,
                undefined,
                5,
                options,
            );
        }

        const createServerError = (code: number, message = 'refused') => {
            const { MongoServerError } = require('mongodb');
            return new MongoServerError({ message, code });
        };

        it.each([10334, 17419, 121])('stores the outcome when the server refused the document with the code %i', async (code) => {
            sinon.stub(records, 'updateOne').onFirstCall().rejects(createServerError(code)).callThrough();

            expect(await finalize()).toBe(true);

            expect(await records.findOne()).toMatchObject({ status: 'failed', lastError: `${NOT_STORED}refused`, executionHistory: [] });
        });

        it.each([
            ['a lost connection', () => new (require('mongodb').MongoNetworkError)('connection lost')],
            ['a lock timeout', () => createServerError(24)],
            ['a change of the primary', () => createServerError(10107)],
            ['a shutdown', () => createServerError(11600)],
            ['a time limit', () => createServerError(262)],
            ['a failed write concern', () => createServerError(64)],
        ])('does not happen after %s', async (_, createError) => {
            const error = createError();
            const updateOne = sinon.stub(records, 'updateOne').onFirstCall().rejects(error).callThrough();

            await expect(finalize()).rejects.toBe(error);

            expect(updateOne.callCount).toBe(1);
            expect(await records.findOne()).toEqual({ _id: 'record', ...record });
        });

        it('does not touch a record that another worker has taken over', async () => {
            const startedAt = new Date(record.startedAt.getTime() + 1000);
            const updateOne = records.updateOne.bind(records);
            sinon
                .stub(records, 'updateOne')
                .onFirstCall()
                .callsFake(async () => {
                    await updateOne({ _id: 'record' }, { $set: { startedAt } });
                    throw createServerError(121);
                })
                .callThrough();

            expect(await finalize()).toBe(false);

            expect(await records.findOne()).toEqual({ _id: 'record', ...record, startedAt });
        });

        it('cuts the reason in the stored error', async () => {
            sinon
                .stub(records, 'updateOne')
                .onFirstCall()
                .rejects(createServerError(121, 'x'.repeat(5000)))
                .callThrough();

            await finalize();

            const { lastError } = await records.findOne();
            expect(lastError).toHaveLength(NOT_STORED.length + 200);
            expect(lastError.endsWith(CUT_MARK)).toBe(true);
        });
    });
});
