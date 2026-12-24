import { ObjectId, ReadPreference } from 'mongodb';
import type { InitOptions } from '../src';
import { readInitOptions } from '../src/readInitOptions';
import { getNewInstance, waitUntil } from './testHelpers';

const read = (options: object) => readInitOptions(options as InitOptions) as Record<string, unknown>;
const monitoring = (options: object) => ({ monitoring: { enabled: true, ...options } });

type Refusals = [name: string, values: unknown[], mustBe: string][];
const oneRowPerValue = (refusals: Refusals) => refusals.flatMap(([name, values, mustBe]) => values.map((value) => ({ name, value, mustBe })));

describe('init - values of the options', () => {
    const refusedOptions: Refusals = [
        ...['onError', 'onInfo', 'taskCaller', 'cronTaskCaller', 'cronTaskFilter', 'reactiveTaskCaller', 'reactiveTaskFilter', 'collectionFactory'].map(
            (name): Refusals[number] => [name, [false, 'text', 5, {}], 'a function'],
        ),
        ['runCronTasks', ['false', 'true', ' '], 'true or false'],
        ['cronTaskConcurrency', [0, -1, NaN, Infinity, '', '0', 'two', true, {}], 'a number from 1 up (an instance that should run no cron tasks needs'],
        ['reactiveTaskConcurrency', [-1, NaN, Infinity, '', 'two', true, {}], 'a number from 0 up'],
        ['visibilityTimeoutMs', [0, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER, '', '1m', true], 'a positive, finite number of milliseconds'],
        ['instanceId', [new ObjectId(), new Date(), {}, [], true, NaN], 'a text'],
        ['uri', [5, {}, new URL('mongodb://localhost')], 'a connection string'],
        ['mongoClient', [{}, 'mongodb://localhost', Promise.resolve()], 'a MongoClient of the driver'],
        ['clientOptions', [5, 'maxPoolSize=5'], 'an object'],
        ['globalsCollection', [5, true, {}], 'a collection name or a Collection'],
        ['monitoring', [true, false, 'cluster', 5], 'an object such as { enabled: true }'],
        ['cronExpressionParserOptions', ['Asia/Tokyo', true], 'an object'],
    ];
    it.each(oneRowPerValue(refusedOptions))('refuses $name: $value', ({ name, value, mustBe }) => {
        expect(() => read({ [name]: value })).toThrow(`init(): '${name}' must be ${mustBe}`);
    });

    const refusedMonitoring: Refusals = [
        ['enabled', ['false', 'true'], 'true or false'],
        ['pushIntervalMs', [0, -1, NaN, Infinity, 2 ** 31, '', '1m'], 'a number of milliseconds from 1 to 2147483647'],
        ['scrapeMode', ['instance', '', true], `'cluster' or 'local'`],
        ['readPreference', ['Secondary', '', 5], 'one of primary, primaryPreferred, secondary, secondaryPreferred, nearest'],
    ];
    it.each(oneRowPerValue(refusedMonitoring))('refuses monitoring.$name: $value', ({ name, value, mustBe }) => {
        expect(() => read(monitoring({ [name]: value }))).toThrow(`init(): 'monitoring.${name}' must be ${mustBe}`);
    });

    it('refuses an unknown time zone', () => {
        const readTimeZone = (tz: string) => read({ cronExpressionParserOptions: { tz } });

        expect(readTimeZone('Asia/Tokyo')).toEqual({ cronExpressionParserOptions: { tz: 'Asia/Tokyo' } });
        for (const tz of ['Asia/Tokio', '']) {
            expect(() => readTimeZone(tz)).toThrow(`init(): 'cronExpressionParserOptions.tz' must be a time zone such as 'Europe/Prague', got '${tz}'.`);
        }
    });

    it.each([undefined, null, 'mongodb://localhost'])('refuses %j in the place of the options', (options) => {
        expect(() => read(options as any)).toThrow('init(): the options must be an object such as { uri: ');
    });

    it('never writes a password into an error', () => {
        const uri = 'mongodb://user:secret@localhost';
        for (const options of [uri, { mongoClient: uri }, { uri: new URL(uri) }, { clientOptions: uri }]) {
            expect(() => read(options as any)).toThrow(/^init\(\): (?!.*secret)/);
        }
    });

    it.each([0, NaN, '1M', '5000', '', 'CRON 61 * * * *', true])('refuses the cleanup interval %j', (reactiveTaskCleanupInterval) => {
        expect(() => read({ reactiveTaskCleanupInterval })).toThrow(/^init\(\): 'reactiveTaskCleanupInterval': Invalid interval\. /);
    });

    it.each<[string, unknown, unknown]>([
        ['cronTaskConcurrency', '5', 5],
        ['cronTaskConcurrency', 0.5, 0.5],
        ['reactiveTaskConcurrency', 0, 0],
        ['reactiveTaskConcurrency', ' 0 ', 0],
        ['visibilityTimeoutMs', '60000', 60000],
        ['instanceId', '', ''],
        ['instanceId', 0, ''],
        ['instanceId', 4711, '4711'],
        ['globalsCollection', '', ''],
        ['runCronTasks', false, false],
        ['runCronTasks', 0, 0],
        ['runCronTasks', 1, 1],
        ['runCronTasks', '', ''],
        ['reactiveTaskCleanupInterval', 3600000, 3600000],
        ['reactiveTaskCleanupInterval', '24h', '24h'],
        ['reactiveTaskCleanupInterval', 'CRON 0 3 * * *', 'CRON 0 3 * * *'],
        ['monitoring', { enabled: true, pushIntervalMs: '10000' }, { enabled: true, pushIntervalMs: 10000 }],
        ['monitoring', { enabled: true, scrapeMode: 'local', pushIntervalMs: 0 }, { enabled: true, scrapeMode: 'local', pushIntervalMs: 0 }],
        ['monitoring', { enabled: false, pushIntervalMs: 0 }, { enabled: false, pushIntervalMs: 0 }],
        ['monitoring', { enabled: false, scrapeMode: null, client: undefined }, { enabled: false }],
        ['monitoring', { enabled: true, readPreference: 'nearest' }, { enabled: true, readPreference: 'nearest' }],
        ['monitoring', { enabled: true, readPreference: ReadPreference.secondary }, { enabled: true, readPreference: ReadPreference.secondary }],
        ['cronExpressionParserOptions', { tz: null, hashSeed: 'app' }, { hashSeed: 'app' }],
    ])('reads %s %j', (name, value, expected) => {
        expect(read({ [name]: value })).toEqual({ [name]: expected });
    });

    it('reads options that are getters of a class', () => {
        class Config {
            private readonly secrets = {};
            get runCronTasks() {
                return false;
            }
        }
        expect(read(new Config())).toEqual({ runCronTasks: false });
    });
});

describe('init - unknown options', () => {
    it.each<[object, string]>([
        [{ runCronTask: false }, `runCronTask (did you mean 'runCronTasks'?)`],
        [{ onerror: () => undefined, serviceName: 'orders' }, `onerror (did you mean 'onError'?), serviceName`],
        [monitoring({ pushInterval: 5 }), `monitoring.pushInterval (did you mean 'pushIntervalMs'?)`],
        [{ cronExpressionParserOptions: { timezone: 'Asia/Tokyo' } }, 'cronExpressionParserOptions.timezone'],
    ])('refuses %j', (options, names) => {
        expect(() => read(options)).toThrow(`init(): unknown options: ${names}.`);
    });

    it('says where the options of the driver belong', () => {
        expect(() => read({ maxPoolSize: 5 })).toThrow(`maxPoolSize. Options of the MongoDB driver belong in 'clientOptions'.`);
    });

    it('accepts an unknown name without a value', () => {
        expect(read({ serviceName: undefined })).toEqual({});
    });
});

describe('init - after a refusal and with values of the environment', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(() => {
        instance = getNewInstance();
    });

    afterEach(() => instance.cleanUpInstance());

    async function countRuns(options: object) {
        const { getCollection, reactiveTask, startReactiveTasks } = instance.mongodash;
        await instance.initInstance({ runCronTasks: false, ...options });
        let runs = 0;
        const handler = async () => {
            runs++;
            await new Promise((resolve) => setTimeout(resolve, 300));
        };
        await reactiveTask({ task: 'charge', collection: 'orders', debounce: 0, handler });
        await getCollection('orders').insertOne({});
        await startReactiveTasks();
        await waitUntil(() => getCollection('orders_tasks').findOne({ status: { $in: ['completed', 'failed'] } }), { timeoutMs: 15_000 });
        return runs;
    }

    it('can be called again after a mistake', async () => {
        for (const options of [{ visibilityTimeoutMs: NaN }, { runCronTasks: 'false' as any }, { runCronTask: false }, { reactiveTaskCleanupInterval: '1M' }]) {
            await expect(instance.initInstance(options)).rejects.toThrow('init(): ');
        }

        expect(await countRuns({ visibilityTimeoutMs: 60000 })).toBe(1);
    });

    it('runs a task once with a lock time that is a text', async () => {
        expect(await countRuns({ visibilityTimeoutMs: '60000' })).toBe(1);
    });

    it('uses the default collection for its state when the name is an empty text', async () => {
        expect(await countRuns({ globalsCollection: '' })).toBe(1);
        expect(await instance.mongodash.getCollection('_mongodash_globals').countDocuments()).toBeGreaterThan(0);
    });
});
