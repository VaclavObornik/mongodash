import { ReactiveTaskRetryStrategy } from '../../src/reactiveTasks/ReactiveTaskRetryStrategy';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('reactiveTasks - validation of the task options', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let errors: string[];

    beforeAll(async () => {
        instance = getNewInstance();
        await instance.initInstance();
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
            ['a missing handler', { handler: undefined }, /'handler' must be a function/],
            ['a handler that is not a function', { handler: {} }, /'handler' must be a function/],
            ['a missing name', { task: undefined }, /invalid 'task' name/],
            ['an empty name', { task: '' }, /invalid 'task' name/],
            ['a name that starts with a dollar sign', { task: '$paid' }, /invalid 'task' name/],
            ['a name with an empty part', { task: 'orders..paid' }, /invalid 'task' name/],
            ['a name that ends with a dot', { task: 'orders.' }, /invalid 'task' name/],
            ['a missing collection', { collection: undefined }, /'collection' must be/],
            ['a collection that is not an object', { collection: 5 }, /'collection' must be/],
            ['an empty collection name', { collection: '' }, /'collection' must be/],
            ['a debounce of NaN', { debounce: NaN }, /'debounce' must be a non-negative number/],
            ['an infinite debounce', { debounce: Infinity }, /'debounce' must be a non-negative number/],
            ['a debounce of null', { debounce: null }, /'debounce'/],
            ['a history limit of NaN', { executionHistoryLimit: NaN }, /'executionHistoryLimit' must be an integer/],
            ['a fractional history limit', { executionHistoryLimit: 1.5 }, /'executionHistoryLimit' must be an integer/],
            ['an infinite history limit', { executionHistoryLimit: Infinity }, /'executionHistoryLimit' must be an integer/],
            ['an unknown deleteWhen', { cleanupPolicy: { deleteWhen: 'nevr' } }, /deleteWhen.*"nevr"/],
            ['a cleanup policy that is not an object', { cleanupPolicy: 'never' }, /'cleanupPolicy' must be an object/],
            ['a handler version of NaN', { evolution: { handlerVersion: NaN } }, /handlerVersion must be a non-negative integer/],
        ])('refuses %s', async (_name, options, message) => {
            await expect(register(options)).rejects.toThrow(message);
        });
    });

    it('refuses a collection of another database, which it would never watch', async () => {
        const collection = instance.mongodash.getMongoClient().db('mongodashOtherDatabase').collection('validated');
        await expect(register({ collection })).rejects.toThrow(/'mongodashOtherDatabase'/);
    });

    it('accepts a collection of the default database', async () => {
        await register({ collection: instance.mongodash.getMongoClient().db().collection('validated') });
        expect(errors).toEqual([]);
    });

    describe('accepted values', () => {
        it.each<[string, Record<string, unknown>]>([
            ['a name with dots', { task: 'orders.paid' }],
            ['a name with a dollar sign inside', { task: 'orders.usd$' }],
            ['no history', { executionHistoryLimit: 0 }],
            ['a debounce of zero', { debounce: 0 }],
            ['the default cleanup policy written as undefined', { cleanupPolicy: { deleteWhen: undefined, keepFor: undefined } }],
            ['keeping the records forever', { cleanupPolicy: { keepFor: Infinity } }],
        ])('accepts %s', async (_name, options) => {
            await register(options);
            expect(errors).toEqual([]);
        });
    });

    describe('unknown options', () => {
        it('reports them once and registers the task', async () => {
            const task = await register({
                fliter: { status: 'paid' },
                retryPolicy: { type: 'fixed', interval: '1s', maxAttemps: 3 },
                cleanupPolicy: { keepfor: '1h' },
            });
            expect(task).toBeDefined();
            expect(errors).toHaveLength(1);
            expect(errors[0]).toMatch(/unknown options are ignored: fliter, retryPolicy\.maxAttemps, cleanupPolicy\.keepfor/);
        });

        it('does not report an option without a value', async () => {
            await register({ fliter: undefined });
            expect(errors).toEqual([]);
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
        await other.initInstance({}, true);
        other.mongodash.configureForTesting();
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
