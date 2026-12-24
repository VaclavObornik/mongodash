import { MongoClient } from 'mongodb';
import { getNewInstance, waitUntil } from './testHelpers';
const { cleanTestingDatabases, getConnectionString } = require('../tools/testingDatabase');

jest.setTimeout(30_000);

type Mongodash = ReturnType<typeof getNewInstance>['mongodash'];

let instance: ReturnType<typeof getNewInstance>;
let errors: Error[];

beforeEach(() => {
    instance = getNewInstance();
    errors = [];
    instance.setOnError((error) => errors.push(error));
});

afterEach(() => instance.cleanUpInstance());

const cronTasks = {
    option: 'cronTaskFilter',
    register: ({ cronTask }: Mongodash, name: string, run: () => Promise<void>) => cronTask(name, '20ms', run),
    start: async ({ startCronTasks }: Mongodash) => startCronTasks(),
};
const reactiveTasks = {
    option: 'reactiveTaskFilter',
    register: ({ reactiveTask }: Mongodash, name: string, run: () => Promise<void>) =>
        reactiveTask({ task: name, collection: 'orders', debounce: 0, handler: run }),
    start: async ({ getCollection, startReactiveTasks }: Mongodash) => {
        await getCollection('orders').insertOne({});
        await startReactiveTasks();
    },
};

describe.each([cronTasks, reactiveTasks])('$option', ({ option, register, start }) => {
    const init = (filter: (task: { task?: string; taskId?: string }) => unknown) =>
        instance.initInstance({ runCronTasks: false, onInfo: () => undefined, [option]: filter });

    it.each([
        ['resolves', async () => false],
        ['rejects', () => Promise.reject(new Error('no config'))],
    ])('is refused at the registration when it answers with a promise that %s', async (_name, filter) => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            await init(filter);

            await expect(register(instance.mongodash, 'nightly', async () => {})).rejects.toThrow(`${option} must return true or false, not a promise.`);

            expect(instance.mongodash.getRegisteredCronTaskIds()).toEqual([]);
            expect(instance.mongodash._scheduler.getRegistry().getAllTasks()).toEqual([]);
            await new Promise((resolve) => setImmediate(resolve));
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    /** Registers one task for each answer. The test can change the answers later. */
    async function startTasks(answers: Record<string, () => unknown>) {
        const filter = jest.fn(({ task, taskId }) => answers[task ?? taskId]());
        await init(filter);
        const runs: string[] = [];
        for (const name of Object.keys(answers)) {
            await register(instance.mongodash, name, async () => void runs.push(name));
        }
        await start(instance.mongodash);
        const waitForMorePolls = async () => {
            const calls = filter.mock.calls.length + 3 * Object.keys(answers).length;
            await waitUntil(() => filter.mock.calls.length >= calls, { timeoutMs: 15_000, message: 'three more polls' });
        };
        return { runs, waitForMorePolls };
    }

    it('leaves out a task that it answers false for', async () => {
        const { runs, waitForMorePolls } = await startTasks({ allowed: () => true, excluded: () => false });

        await waitUntil(() => runs.includes('allowed'));
        await waitForMorePolls();
        expect(runs).not.toContain('excluded');
        expect(errors).toEqual([]);
    });

    it('leaves out only the task that it fails for, until it answers again', async () => {
        const fail = () => {
            throw new Error('no config');
        };
        const answers: Record<string, () => unknown> = { known: () => true, new: fail };
        const { runs, waitForMorePolls } = await startTasks(answers);

        await waitUntil(() => runs.includes('known'));
        await waitForMorePolls();
        expect(runs).not.toContain('new');
        expect(errors.map(({ message, cause }: any) => [message, cause])).toEqual([
            [`${option} failed for the task 'new', so this instance does not run it: no config`, new Error('no config')],
        ]);

        answers.new = () => true;
        await waitUntil(() => runs.includes('new'), { timeoutMs: 15_000 });
        expect(errors).toHaveLength(1);

        answers.new = fail;
        await waitUntil(() => errors.length === 2, { timeoutMs: 15_000, message: 'a report of the next failure' });
    });

    it('counts an answer that is suddenly a promise as a failure', async () => {
        const answers: Record<string, () => unknown> = { known: () => true, nightly: () => false };
        const { runs, waitForMorePolls } = await startTasks(answers);

        answers.nightly = async () => true;
        await waitUntil(() => errors.length > 0, { timeoutMs: 15_000 });
        await waitForMorePolls();
        expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining(`: ${option} must return true or false, not a promise.`)]);
        expect(runs).not.toContain('nightly');
    });
});

it('startReactiveTasks() refuses a filter with a promise when the task was registered before init() has finished', async () => {
    const { init, reactiveTask, startReactiveTasks } = instance.mongodash;
    await cleanTestingDatabases();
    const mongoClient = new MongoClient(getConnectionString());
    const initialized = init({ mongoClient, runCronTasks: false, onInfo: () => undefined, reactiveTaskFilter: (async () => true) as any });
    await reactiveTask({ task: 'nightly', collection: 'orders', handler: async () => {} });

    await expect(startReactiveTasks()).rejects.toThrow('reactiveTaskFilter must return true or false, not a promise.');

    await initialized;
});

it('runCronTask() also runs a task that the cronTaskFilter leaves out', async () => {
    await instance.initInstance({ runCronTasks: false, onInfo: () => undefined, cronTaskFilter: () => false });
    const run = jest.fn(async () => {});
    await instance.mongodash.cronTask('excluded', '1h', run);

    await instance.mongodash.runCronTask('excluded');

    expect(run).toHaveBeenCalledTimes(1);
});
