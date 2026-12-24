import { createServer } from 'node:http';
import { ClientSession, Collection, MongoClient, ObjectId } from 'mongodb';
import mongodash, {
    CleanupPolicy,
    CODE_CRON_TASK_FAILED,
    CODE_MANUAL_TRIGGER,
    CODE_REACTIVE_TASK_FAILED,
    CODE_REACTIVE_TASK_RUN_LOST,
    countReactiveTasks,
    CronPagedResult,
    cronTask,
    CronTaskRecord,
    CronTaskRun,
    getCollection,
    getCronTasksList,
    getMongoClient,
    getPrometheusMetrics,
    getReactiveTasks,
    getRegisteredCronTaskIds,
    init,
    InitOptions,
    isLockAlreadyAcquiredError,
    LockAlreadyAcquiredError,
    OnError,
    OnInfo,
    PagedResult,
    PostCommitHook,
    processInBatches,
    ProcessInBatchesResult,
    PrometheusRegistry,
    reactiveTask,
    ReactiveTask,
    ReactiveTaskContext,
    ReactiveTaskHandler,
    ReactiveTaskQuery,
    ReactiveTaskRecord,
    ReactiveTaskStatus,
    registerPostCommitHook,
    RetryPolicy,
    retryReactiveTasks,
    runCronTask,
    scheduleCronTaskImmediately,
    serveDashboard,
    ServeDashboardOptions,
    startCronTasks,
    startReactiveTasks,
    stopCronTasks,
    stopReactiveTasks,
    TaskConditionFailedError,
    withLock,
    withTransaction,
} from 'mongodash';
import {
    assertNoReactiveTaskErrors,
    AssertNoReactiveTaskErrorsOptions,
    configureForTesting,
    resolveWhitelistFilter,
    waitUntil,
    waitUntilReactiveTasksIdle,
    WhitelistRule,
} from 'mongodash/testing';
import { expectType } from './expectType.js';

interface User {
    _id: ObjectId;
    email: string;
    active: boolean;
    address?: { city: string };
}

const onError: OnError = (error) => console.error(error.message);
const onInfo: OnInfo = ({ code, message }) => console.log([CODE_CRON_TASK_FAILED, CODE_REACTIVE_TASK_FAILED, CODE_REACTIVE_TASK_RUN_LOST, CODE_MANUAL_TRIGGER].includes(code), message);

expectType<typeof init, typeof mongodash.init>();

export async function initialize(client: MongoClient): Promise<void> {
    await init({ uri: 'mongodb://127.0.0.1/app' });
    await init({ uri: 'mongodb://127.0.0.1/app', clientOptions: { maxPoolSize: 5 } });

    const options: InitOptions = {
        mongoClient: client,
        onError,
        onInfo,
        globalsCollection: client.db().collection('globals'),
        taskCaller: (task) => task(),
        runCronTasks: true,
        cronTaskConcurrency: 2,
        cronExpressionParserOptions: { tz: 'Europe/Prague' },
        cronTaskFilter: ({ taskId }) => taskId !== 'skipped',
        reactiveTaskConcurrency: 5,
        reactiveTaskFilter: ({ task }) => task !== 'skipped',
        reactiveTaskCleanupInterval: '24h',
        monitoring: { enabled: true, scrapeMode: 'cluster', pushIntervalMs: 60000, readPreference: 'secondaryPreferred' },
    };
    await init(options);

    // @ts-expect-error an unknown scrape mode
    await init({ uri: 'mongodb://127.0.0.1/app', monitoring: { enabled: true, scrapeMode: 'other' } });

    // @ts-expect-error monitoring options without a decision about "enabled"
    await init({ uri: 'mongodb://127.0.0.1/app', monitoring: { scrapeMode: 'local' } });

    // @ts-expect-error an object that is not a Prometheus client module
    await init({ uri: 'mongodb://127.0.0.1/app', monitoring: { enabled: true, client: { Registry: class {} } } });
}

export async function collections(): Promise<void> {
    expectType<MongoClient, ReturnType<typeof getMongoClient>>();

    const users = getCollection<User>('users');
    expectType<Collection<User>, typeof users>();

    const result = await processInBatches(
        users,
        { active: true },
        (doc) => ({ updateOne: { filter: { _id: doc._id }, update: { $set: { active: false } } } }),
        async (operations) => {
            await users.bulkWrite(operations);
        },
        { batchSize: 10, shouldStop: () => false },
    );
    expectType<ProcessInBatchesResult, typeof result>();
    await processInBatches(
        users,
        [{ $match: { active: true } }],
        (doc) => doc.email,
        async (emails: string[]) => console.log(emails),
    );
}

export async function locksAndTransactions(id: ObjectId): Promise<void> {
    const locked = await withLock(id, async () => 1, { maxWaitForLock: 1000, startingDelay: 50, expireIn: 15000 });
    expectType<number, typeof locked>();
    await withLock('lock', async () => undefined).catch((error) => {
        if (!isLockAlreadyAcquiredError(error) || error instanceof LockAlreadyAcquiredError) throw error;
    });

    const inserted = await withTransaction(async (session: ClientSession) => {
        const hook: PostCommitHook = () => console.log('committed');
        registerPostCommitHook(session, hook);
        const users = getCollection<User>('users');
        const { insertedId } = await users.insertOne({ _id: id, email: 'a@example.com', active: true }, { session });
        return insertedId;
    });
    expectType<ObjectId, typeof inserted>();
}

export async function cron(): Promise<void> {
    await cronTask('interval', '5m 20s', async () => console.log('run'));
    await cronTask(
        'function',
        async () => new Date(),
        () => undefined,
    );
    await runCronTask('interval');
    await scheduleCronTaskImmediately('interval');

    startCronTasks();
    const stop: () => void = stopCronTasks;
    stop();
    expectType<Promise<void>, ReturnType<typeof stopCronTasks>>();

    expectType<string[], ReturnType<typeof getRegisteredCronTaskIds>>();
    const list = await getCronTasksList({ filter: 'interval', limit: 10, skip: 0, sort: { field: 'nextRunAt', direction: 1 } });
    expectType<CronPagedResult<CronTaskRecord>, typeof list>();
    expectType<CronTaskRun[], CronTaskRecord['lastRuns']>();
    // @ts-expect-error a field that the database does not know
    await getCronTasksList({ sort: { field: 'status', direction: 1 } });
}

export async function reactive(): Promise<void> {
    const retryPolicy: RetryPolicy = { type: 'exponential', min: '1s', max: '1m', maxAttempts: 3 };
    const cleanupPolicy: CleanupPolicy = { deleteWhen: 'sourceDocumentDeleted', keepFor: '7d' };
    const handler: ReactiveTaskHandler<User> = async (context: ReactiveTaskContext<User>) => {
        const user = await context.getDocument();
        expectType<User, typeof user>();
        expectType<ObjectId, typeof context.docId>();
        if (!user.active) context.deferCurrent(1000);
        if (!user.email) throw new TaskConditionFailedError();
        await withTransaction(async (session) => {
            await context.getDocument({ session, projection: { email: 1 } });
            await context.markCompleted({ session });
        });
    };

    const task: ReactiveTask<User> = {
        task: 'welcome-email',
        collection: getCollection<User>('users'),
        filter: { active: true, 'address.city': 'Prague' },
        watchProjection: { email: 1 },
        debounce: '1s',
        retryPolicy,
        cleanupPolicy,
        evolution: { handlerVersion: 2, onHandlerVersionChange: 'reprocess_failed' },
        handler,
    };
    await reactiveTask(task);
    await reactiveTask({ task: 'untyped', collection: 'users', handler: async ({ docId, watchedValues }) => console.log(docId, watchedValues) });

    // @ts-expect-error the handler is required
    await reactiveTask({ task: 'incomplete', collection: 'users' });

    await startReactiveTasks();

    const status: ReactiveTaskStatus = 'failed';
    const query: ReactiveTaskQuery = { task: ['welcome-email'], status, errorMessage: /timeout/, sourceDocFilter: { email: 'a@example.com' } };
    const page = await getReactiveTasks(query, { limit: 10, sort: { field: 'updatedAt', direction: -1 } });
    expectType<PagedResult<ReactiveTaskRecord>, typeof page>();
    expectType<Date | null, (typeof page.items)[number]['nextRunAt']>();
    expectType<number, Awaited<ReturnType<typeof countReactiveTasks>>>();
    expectType<{ modifiedCount: number }, Awaited<ReturnType<typeof retryReactiveTasks>>>();

    await stopReactiveTasks();
}

export async function testingTools(): Promise<void> {
    const whitelist: WhitelistRule[] = [{ collection: 'users', filter: { email: 'a@example.com' }, task: 'welcome-email' }];
    configureForTesting({ debounce: 5, minPollMs: 5 });
    await waitUntil(async () => true, { timeoutMs: 1000, pollIntervalMs: 10, stabilityDurationMs: 20 });
    await waitUntilReactiveTasksIdle({ whitelist, timeoutMs: 1000 });
    await assertNoReactiveTaskErrors({ since: new Date(), whitelist });
    await resolveWhitelistFilter(whitelist, getCollection('users'));
}

// Without return types on purpose: the declarations of an app then have to name every type in these options.
export const withDashboardDefaults = (options: ServeDashboardOptions) => ({ ...options });
export const withAssertDefaults = (options: AssertNoReactiveTaskErrorsOptions) => ({ excludeErrors: [/expected/], ...options });

export const server = createServer(async (req, res) => {
    if (req.url === '/metrics') {
        const registry = await getPrometheusMetrics();
        expectType<PrometheusRegistry | null, typeof registry>();
        if (!registry) {
            res.writeHead(503).end();
            return;
        }
        res.setHeader('Content-Type', registry.contentType);
        res.end(await registry.metrics());
        return;
    }
    if (!(await serveDashboard(req, res))) {
        res.writeHead(404).end();
    }
});
