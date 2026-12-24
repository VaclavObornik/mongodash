import { Code, Decimal128, ObjectId } from 'mongodb';
import { ReactiveTaskRetryStrategy } from '../../src/reactiveTasks/ReactiveTaskRetryStrategy';
import { validateTaskDefinition } from '../../src/reactiveTasks/validateTaskDefinition';
import { getNewInstance, waitUntil } from '../testHelpers';

const HOUR = 60 * 60 * 1000;

describe('reactiveTasks - validation of the task options', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let errors: string[];

    beforeAll(async () => {
        instance = getNewInstance();
        await instance.initInstance({ onInfo: () => undefined });
    }, 10000);

    beforeEach(() => {
        errors = [];
        instance.setOnError((error) => errors.push(error.message));
    });

    afterAll(async () => {
        await instance.cleanUpInstance();
    });

    let counter = 0;
    const register = async (options: Record<string, unknown>) => {
        counter += 1;
        const task = `validated-${counter}`;
        await instance.mongodash.reactiveTask({ task, collection: 'validated', handler: async () => {}, ...options } as any);
        return instance.mongodash._scheduler.getRegistry().getTask(task);
    };

    describe('refused values', () => {
        it.each<[string, Record<string, unknown>, RegExp]>([
            ['a missing name', { task: undefined }, /invalid 'task' name/],
            ['a name with a null character', { task: 'a\0b' }, /invalid 'task' name/],
            ['a missing collection', { collection: undefined }, /'collection' must be/],
            ['a collection of null', { collection: null }, /'collection' must be/],
            ['a debounce of NaN', { debounce: NaN }, /'debounce' must be a non-negative number/],
            ['an infinite debounce', { debounce: Infinity }, /'debounce' must be a non-negative number/],
            ['a debounce of null', { debounce: null }, /'debounce'/],
            ['a name that is a number', { task: 5 }, /invalid 'task' name: 5/],
            ['a missing handler', { handler: undefined }, /'handler' must be a function, got undefined/],
            ['a history limit of NaN', { executionHistoryLimit: NaN }, /'executionHistoryLimit' must be an integer from 0 up, got NaN/],
            ['a history limit with a fraction', { executionHistoryLimit: 2.5 }, /'executionHistoryLimit' must be an integer from 0 up, got 2\.5/],
            ['a history limit that is too large', { executionHistoryLimit: Infinity }, /'executionHistoryLimit' must be an integer from 0 up, got Infinity/],
            ['a negative history limit', { executionHistoryLimit: -1 }, /'executionHistoryLimit' must be an integer from 0 up, got -1/],
            ['a cleanup policy that is a text', { cleanupPolicy: 'never' }, /'cleanupPolicy' must be an object, got 'never'/],
            ['a cleanup policy that is true', { cleanupPolicy: true }, /'cleanupPolicy' must be an object, got true/],
            ['an unknown deleteWhen', { cleanupPolicy: { deleteWhen: 'Never' } }, /'cleanupPolicy.deleteWhen' must be one of .*, got 'Never'/],
            ['a cleanup policy that is a list', { cleanupPolicy: [] }, /'cleanupPolicy' must be an object, got \[\]/],
            ['a negative keepFor', { cleanupPolicy: { keepFor: -1 } }, /'cleanupPolicy.keepFor' must be a non-negative number .* got -1/],
            ['a keepFor of NaN', { cleanupPolicy: { keepFor: NaN } }, /'cleanupPolicy.keepFor' must be a non-negative number .* got NaN/],
            ['a negative text as keepFor', { cleanupPolicy: { keepFor: '-1h' } }, /'cleanupPolicy.keepFor': '-1h' is negative/],
            ['a negative text as debounce', { debounce: '-1s' }, /'debounce': '-1s' is negative/],
            ['a debounce that is too long for a date', { debounce: Number.MAX_SAFE_INTEGER }, /^Task 'validated-\d+': 'debounce' is too long/],
            ['such a text as debounce', { debounce: '9000000y' }, /'debounce' is too long/],
            ['a wrong retry policy', { retryPolicy: { type: 'fixed', interval: '-1s' } }, /^Task 'validated-\d+': .*'interval': '-1s' is negative/],
            ['a watchProjection that is a list', { watchProjection: ['status'] }, /'watchProjection' must be an object .*, got \[ 'status' \]/],
            ['a watchProjection that is a text', { watchProjection: 'status' }, /'watchProjection' must be an object .*, got 'status'/],
            ['a nested watchProjection', { watchProjection: { address: { city: 1 } } }, /^Task 'validated-\d+': 'address.city' in the watchProjection is .* 1/],
            ['a watchProjection with the time', { watchProjection: { at: '$$NOW' } }, /^Task 'validated-\d+': '\$\$NOW' cannot be used in the watchProjection/],
            ['a watchProjection that leaves a field out', { watchProjection: { a: 0 } }, /'a' in the watchProjection is 0, but it cannot leave fields out/],
            ['a retry policy that is only a type', { retryPolicy: 'fixed' }, /'retryPolicy' must be an object, got 'fixed'/],
            ['a retry policy of false', { retryPolicy: false }, /'retryPolicy' must be an object, got false/],
            ['intervals that are a text', { retryPolicy: { type: 'series', intervals: '5s' } }, /requires non-empty 'intervals' array/],
            [
                'a text in the place of a boolean',
                { retryPolicy: { type: 'fixed', interval: '1s', resetRetriesOnDataChange: 'false' } },
                /'retryPolicy\.resetRetriesOnDataChange' must be true or false, got 'false'/,
            ],
            ['an evolution that is a number', { evolution: 2 }, /^Task 'validated-\d+': 'evolution' must be an object, got 2/],
            ['a handler version that is a text', { evolution: { handlerVersion: '2' } }, /'evolution.handlerVersion' must be a non-negative integer, got '2'/],
            [
                'an unknown reaction to a new version',
                { evolution: { onHandlerVersionChange: 'all' } },
                /'evolution.onHandlerVersionChange' must be one of none, reprocess_failed, reprocess_all, got 'all'/,
            ],
            [
                'a text as reconcileOnTriggerChange',
                { evolution: { reconcileOnTriggerChange: 'no' } },
                /'evolution.reconcileOnTriggerChange' must be true or false, got 'no'/,
            ],
            ['a mistyped evolution', { evolution: { handlerversion: 2 } }, /unknown options: evolution.handlerversion \(did you mean 'handlerVersion'\?\)/],
            ['a handler version of NaN', { evolution: { handlerVersion: NaN } }, /'evolution.handlerVersion' must be .* got NaN/],
        ])('refuses %s', async (_name, options, message) => {
            await expect(register(options)).rejects.toThrow(message);
            expect(instance.mongodash._scheduler.getRegistry().getAllTasks()).toEqual([]);
        });

        describe.each<[string, (duration: string) => Record<string, unknown>]>([
            ['debounce', (debounce) => ({ debounce })],
            ['cleanupPolicy.keepFor', (keepFor) => ({ cleanupPolicy: { keepFor } })],
            ['interval', (interval) => ({ retryPolicy: { type: 'linear', interval } })],
            ['intervals[0]', (interval) => ({ retryPolicy: { type: 'series', intervals: [interval] } })],
            ['min', (min) => ({ retryPolicy: { type: 'exponential', min, max: '1d' } })],
            ['max', (max) => ({ retryPolicy: { type: 'exponential', min: '1s', max } })],
            ['maxDuration', (maxDuration) => ({ retryPolicy: { type: 'fixed', interval: '1s', maxDuration } })],
        ])('of %s', (option, getOptions) => {
            it.each([
                ['1M', 'can mean minutes or months'],
                ['3 foo 1h', 'is not a duration'],
            ])('refuses the duration %j', async (duration, mistake) => {
                await expect(register(getOptions(duration))).rejects.toThrow(`Invalid duration format for '${option}': '${duration}' ${mistake}`);
            });
        });

        const now = () => new Date();
        const paid = Symbol('paid');

        it.each<[string, Record<string, unknown>]>([
            ['filter.at', { filter: { at: now } }],
            ['filter.at', { filter: { status: 'paid', at: now } }],
            ['filter.at.$gte', { filter: { at: { $gte: now } } }],
            ['filter.at.$in.1', { filter: { at: { $in: [null, now] } } }],
            ['filter.$or.1.at', { filter: { $or: [{ n: 1 }, { at: now }] } }],
            ['filter.items.$elemMatch.at.$lt', { filter: { items: { $elemMatch: { at: { $lt: now } } } } }],
            ['filter.size.at', { filter: { size: new Map([['at', now]]) } }],
            ['filter.$expr', { filter: { $expr: now } }],
            ['filter.$expr.$eq.1.at', { filter: { $expr: { $eq: ['$last', { at: now }] } } }],
            ['filter', { filter: now }],
            ['watchProjection.last.$mergeObjects.1.at', { watchProjection: { last: { $mergeObjects: ['$last', { at: now }] } } }],
        ])('refuses a function as %s', async (path, options) => {
            await expect(register(options)).rejects.toThrow(`'${path}' is [Function: now], which cannot be sent to MongoDB. Write the value itself.`);
        });

        it.each<[string, string, Record<string, unknown>]>([
            ['Symbol(paid)', 'filter.status', { filter: { status: paid } }],
            ['Symbol(paid)', 'filter.status.$in.0', { filter: { status: { $in: [paid] } } }],
            ['Symbol(paid)', 'watchProjection.isPaid.$eq.1', { watchProjection: { isPaid: { $eq: ['$status', paid] } } }],
            ['Invalid Date', 'filter.at.$gte', { filter: { at: { $gte: new Date(NaN) } } }],
            ['Promise { 5 }', 'filter.shopId', { filter: { shopId: Promise.resolve(5) } }],
        ])('refuses %s as %s', async (value, path, options) => {
            await expect(register(options)).rejects.toThrow(`'${path}' is ${value}, which cannot be sent to MongoDB. Write the value itself.`);
        });

        it('refuses a collection of another database', async () => {
            const collection = instance.mongodash.getMongoClient().db('mongodashOther').collection('validated');
            await expect(register({ collection })).rejects.toThrow(`in the database 'mongodashOther', but reactive tasks watch only the default database`);
        });
    });

    // Older drivers refuse the name on their own, so the registration cannot be used here.
    it.each<unknown>(['', 5, {}])('refuses a collection of %j', (collection) => {
        const validate = () => validateTaskDefinition({ task: 'tested', collection, handler: async () => {} } as any);
        expect(validate).toThrow(/^Task 'tested': 'collection' must be a collection name or a Collection, got /);
    });

    it('accepts a collection of the default database', async () => {
        await register({ collection: instance.mongodash.getMongoClient().db().collection('validated') });
        expect(errors).toEqual([]);
    });

    describe('accepted values', () => {
        it.each<[string, Record<string, unknown>]>([
            ['a name with dots', { task: 'orders.paid' }],
            ['a name with a dollar sign inside', { task: 'orders.usd$' }],
            ['a name that starts with a dollar sign', { task: '$paid' }],
            ['a name with an empty part', { task: 'orders..paid' }],
            ['a filter with BSON values', { filter: { code: new Code('x'), price: { $in: [Decimal128.fromString('5'), new ObjectId()] } } }],
            ['a filter with own toBSON() methods', { filter: { price: { toBSON: () => 5 }, at: Object.assign(() => 5, { toBSON: () => 5 }) } }],
            ['no history', { executionHistoryLimit: 0 }],
            ['the longest history', { executionHistoryLimit: 2 ** 31 }],
            ['a debounce of zero', { debounce: 0 }],
            ['the default cleanup policy written as undefined', { cleanupPolicy: { deleteWhen: undefined, keepFor: undefined } }],
            ['a watchProjection of null', { watchProjection: null }],
            ['a watchProjection of false', { watchProjection: false }],
            ['keeping the records for longer than a date can say', { cleanupPolicy: { keepFor: Number.MAX_SAFE_INTEGER } }],
            ['keeping the records forever', { cleanupPolicy: { keepFor: Infinity } }],
        ])('accepts %s', async (_name, options) => {
            await register(options);
            expect(errors).toEqual([]);
        });

        it('reads texts as durations', async () => {
            const task = (await register({ debounce: '2s', cleanupPolicy: { keepFor: '3mo' } }))!;
            expect(task).toMatchObject({ debounceMs: 2000, cleanupPolicyParsed: { keepForMs: 3 * 730 * HOUR } });
        });

        it('reads an infinite keepFor as a policy that never deletes', async () => {
            const { cleanupPolicyParsed } = (await register({ cleanupPolicy: { deleteWhen: 'sourceDocumentDeleted', keepFor: Infinity } }))!;
            expect(cleanupPolicyParsed.deleteWhen).toBe('never');
        });
    });

    describe('unknown options', () => {
        it('are refused together, with the most similar known option', async () => {
            const options = {
                fliter: { status: 'paid' },
                owner: 'team-x',
                retryPolicy: { type: 'fixed', interval: '1s', maxAttemps: 3 },
                cleanupPolicy: { deletewhen: 'never' },
            };
            await expect(register(options)).rejects.toThrow(
                `unknown options: fliter (did you mean 'filter'?), owner, retryPolicy.maxAttemps (did you mean 'maxAttempts'?), ` +
                    `cleanupPolicy.deletewhen (did you mean 'deleteWhen'?).`,
            );
        });

        it.each(['description', 'owner', 'tag', 'name', 'meta', 'enabled'])('gives no hint for %s, which is no typo', async (option) => {
            await expect(register({ [option]: 'value' })).rejects.toThrow(new RegExp(`unknown options: ${option}\\.$`));
        });

        it('are accepted without a value', async () => {
            await register({ fliter: undefined });
            expect(errors).toEqual([]);
        });

        it('are allowed as own fields of a class instance, except for likely typos', async () => {
            class ValidatedTask {
                task = 'validated-class';
                collection = 'validated';
                mailer = {};
                _filter = { status: 'paid' };
                get filter() {
                    return this._filter;
                }
                async handler() {}
            }
            const misspelled = Object.assign(new ValidatedTask(), { debonce: 0 });
            await expect(instance.mongodash.reactiveTask(misspelled as any)).rejects.toThrow(`unknown options: debonce (did you mean 'debounce'?).`);

            await instance.mongodash.reactiveTask(new ValidatedTask() as any);
            expect(instance.mongodash._scheduler.getRegistry().getTask('validated-class')!.filter).toEqual({ status: 'paid' });
        });
    });

    describe('retryPolicy', () => {
        it('accepts a frozen object and does not change the object of the caller', async () => {
            const retryPolicy = Object.freeze({ type: 'fixed', interval: '1s' });
            const task = await register({ retryPolicy });
            expect(task!.retryStrategy.policy).toEqual({ type: 'fixed', interval: '1s', maxAttempts: 5, resetRetriesOnDataChange: true });
            expect(retryPolicy).toEqual({ type: 'fixed', interval: '1s' });
        });

        it('keeps one shared object usable for more tasks', async () => {
            const retryPolicy: Record<string, unknown> = { type: 'fixed', interval: '1s' };
            await register({ retryPolicy });
            expect(Object.keys(retryPolicy)).toEqual(['type', 'interval']);
        });

        it('reads numbers in the exponential policy as milliseconds', () => {
            const strategy = new ReactiveTaskRetryStrategy({ type: 'exponential', min: 1000, max: 3000 });
            const delayAfter = (attempts: number) => Math.round((strategy.calculateNextRetry(attempts).getTime() - Date.now()) / 1000);
            expect([1, 2, 3].map(delayAfter)).toEqual([1, 2, 3]);
        });

        it.each([NaN, Infinity, -1])('refuses %s in the exponential policy', (min) => {
            expect(() => new ReactiveTaskRetryStrategy({ type: 'exponential', min, max: '1h' })).toThrow(/'min'/);
        });
    });

    it('stores the history of a task that keeps no entries', async () => {
        const other = getNewInstance();
        await other.initInstance({}, { keepDatabase: true });
        require('../../src/testing').configureForTesting();
        await other.mongodash.reactiveTask({ task: 'noHistory', collection: 'noHistory', executionHistoryLimit: 0, handler: async () => {} });
        await other.mongodash.startReactiveTasks();
        await other.mongodash.getCollection<any>('noHistory').insertOne({ _id: 1 });
        const records = other.mongodash.getCollection('noHistory_tasks');
        try {
            await waitUntil(() => records.findOne({ status: 'completed', executionHistory: [] }), { message: 'the task finished' });
        } finally {
            await other.cleanUpInstance();
        }
    });
});
