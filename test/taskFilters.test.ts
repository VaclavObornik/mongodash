import { getNewInstance, waitUntil } from './testHelpers';

type Mongodash = ReturnType<typeof getNewInstance>['mongodash'];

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
    let instance: ReturnType<typeof getNewInstance>;
    let errors: Error[];

    beforeEach(() => {
        instance = getNewInstance();
        errors = [];
        instance.setOnError((error) => errors.push(error));
    });

    afterEach(() => instance.cleanUpInstance());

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

    it('leaves out only the task that it fails for, until it answers again', async () => {
        const isEnabled: Record<string, { value: boolean }> = { known: { value: true } };
        const filter = jest.fn(({ task, taskId }) => isEnabled[task ?? taskId].value);
        await init(filter);
        const runs: string[] = [];
        for (const name of ['known', 'new']) {
            await register(instance.mongodash, name, async () => void runs.push(name));
        }
        await start(instance.mongodash);

        await waitUntil(() => runs.includes('known'));
        const callsBefore = filter.mock.calls.length;
        await waitUntil(() => filter.mock.calls.length >= callsBefore + 6, { timeoutMs: 15_000, message: 'three more polls' });
        expect(runs).not.toContain('new');
        expect(errors.map(({ message, cause }: any) => [message, cause])).toEqual([
            [expect.stringContaining(`${option} failed for the task 'new', so this instance does not run it: `), expect.any(Error)],
        ]);

        isEnabled.new = { value: true };
        await waitUntil(() => runs.includes('new'), { timeoutMs: 15_000 });
        expect(errors).toHaveLength(1);
    });

    it('counts an answer that is suddenly a promise as a failure', async () => {
        const answers: unknown[] = [true];
        await init(() => (answers.length ? answers.shift() : Promise.resolve(true)));
        const runs: string[] = [];
        await register(instance.mongodash, 'nightly', async () => void runs.push('nightly'));
        await start(instance.mongodash);

        await waitUntil(() => errors.length > 0);
        expect(errors[0].message).toContain(`: ${option} must return true or false, not a promise.`);
        expect(runs).toEqual([]);
    });
});
