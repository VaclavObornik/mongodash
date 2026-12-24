import { MongoClient } from 'mongodb';
import { getNewInstance, waitUntil } from './testHelpers';
const { cleanTestingDatabases, getConnectionString } = require('../tools/testingDatabase');

jest.setTimeout(20_000);

const METRICS_DOC_ID = 'reactive_tasks_metrics_registry';

describe('init - options passed as undefined or null', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(async () => {
        await cleanTestingDatabases();
        instance = getNewInstance();
    });

    afterEach(() => instance.cleanUpInstance());

    const init = (options: object) => instance.mongodash.init({ uri: getConnectionString(), onInfo: () => undefined, ...options } as any);

    async function startWith(options: object) {
        await init({ runCronTasks: false, ...options });
        await instance.mongodash.startReactiveTasks();
        return instance.mongodash._scheduler as any;
    }

    async function hasPushedMetrics() {
        await instance.mongodash.stopReactiveTasks();
        const doc = await instance.mongodash.getCollection<any>('_mongodash_globals').findOne({ _id: METRICS_DOC_ID });
        return doc !== null;
    }

    it('uses the default number of reactive task workers', async () => {
        const scheduler = await startWith({ reactiveTaskConcurrency: undefined });

        expect(scheduler.concurrentRunner.workers).toHaveLength(5);
    });

    it('uses the default push interval, scrape mode and read preference of monitoring', async () => {
        const scheduler = await startWith({ monitoring: { enabled: true, pushIntervalMs: undefined, scrapeMode: undefined, readPreference: undefined } });

        expect(scheduler.metricsCollector.options).toEqual({
            enabled: true,
            pushIntervalMs: 60000,
            scrapeMode: 'cluster',
            readPreference: 'secondaryPreferred',
        });
        expect(await hasPushedMetrics()).toBe(true);
    });

    it('keeps the monitoring options that were passed', async () => {
        const scheduler = await startWith({ monitoring: { enabled: true, pushIntervalMs: 1234, scrapeMode: undefined, readPreference: 'primary' } });

        expect(scheduler.metricsCollector.options).toMatchObject({ pushIntervalMs: 1234, scrapeMode: 'cluster', readPreference: 'primary' });
    });

    it.each([
        ['no monitoring options', {}],
        ['undefined monitoring options', { monitoring: undefined }],
    ])('leaves monitoring off with %s', async (_name, options) => {
        await startWith(options);

        expect(await instance.mongodash.getPrometheusMetrics()).toBeNull();
        expect(await hasPushedMetrics()).toBe(false);
    });

    it.each([
        ['empty options', {}],
        ['other options only', { scrapeMode: 'local' }],
        ['undefined enabled', { enabled: undefined, pushIntervalMs: 10 }],
        ['null enabled', { enabled: null }],
    ])('refuses monitoring with %s, which 2.x turned on', async (_name, monitoring) => {
        await expect(startWith({ monitoring })).rejects.toThrow("The option 'monitoring' needs 'enabled: true' or 'enabled: false'.");
    });

    it('connects with the uri when mongoClient is undefined', async () => {
        await init({ mongoClient: undefined });

        await expect(instance.mongodash.getCollection('any').findOne({})).resolves.toBeNull();
    });

    it('uses the ready mongoClient when uri and clientOptions are undefined', async () => {
        const mongoClient = new MongoClient(getConnectionString());

        await init({ mongoClient, uri: undefined, clientOptions: undefined });

        expect(instance.mongodash.getMongoClient()).toBe(mongoClient);
    });

    it('says what is missing when uri is undefined', async () => {
        await expect(init({ uri: undefined })).rejects.toThrow('The `mongoClient` or the connection `uri` parameter has to be specified.');
    });

    it.each([undefined, null])('runs cron and reactive tasks when every other option is %s', async (missing) => {
        await init({
            clientOptions: missing,
            mongoClient: missing,
            onError: missing,
            onInfo: missing,
            taskCaller: missing,
            collectionFactory: missing,
            globalsCollection: missing,
            runCronTasks: missing,
            cronTaskConcurrency: missing,
            cronExpressionParserOptions: missing,
            cronTaskCaller: missing,
            cronTaskFilter: missing,
            instanceId: missing,
            reactiveTaskConcurrency: missing,
            reactiveTaskCaller: missing,
            reactiveTaskFilter: missing,
            reactiveTaskCleanupInterval: missing,
            visibilityTimeoutMs: missing,
            monitoring: missing,
        });
        const { cronTask, getCollection, reactiveTask, scheduleCronTaskImmediately, startReactiveTasks } = instance.mongodash;
        const ran = new Set<string>();

        await cronTask('cron', '1h', async () => ran.add('cron'));
        await scheduleCronTaskImmediately('cron');
        await reactiveTask({ collection: 'undefinedOptions', task: 'reactive', debounce: 0, handler: async () => void ran.add('reactive') });
        await getCollection('undefinedOptions').insertOne({});
        await startReactiveTasks();

        await waitUntil(() => ran.size === 2);
    });
});
