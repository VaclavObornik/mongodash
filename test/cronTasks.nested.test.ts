import { Collection } from 'mongodb';
import { getNewInstance, Instance, wait, waitUntil } from './testHelpers';

jest.setTimeout(20_000);

const NESTED_CALL_ERROR = 'It is not possible to call runCronTask inside another running task. Use the scheduleCronTaskImmediately() function instead.';
const distantFuture = () => new Date('2100-01-01');

describe('runCronTask called from other tasks', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let errors: string[];
    let onInfo: (info: { code: string; taskId?: string }) => void;
    let events: string[];

    async function init(options: Parameters<Instance['initInstance']>[0] = {}) {
        await instance.initInstance({ onInfo: (info: any) => onInfo(info), ...options });
        await mongodash.cronTask('inner', distantFuture, async () => void events.push('inner ran'));
    }

    beforeEach(() => {
        errors = [];
        events = [];
        onInfo = () => undefined;
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError(({ message }) => errors.push(message));
    });

    afterEach(() => instance.cleanUpInstance());

    /** Fails in a few seconds when the promise never settles. */
    async function outcomeOf(promise: Promise<unknown>): Promise<string> {
        let outcome: string | undefined;
        promise.then(
            () => (outcome = 'resolved'),
            (error) => (outcome = error.message),
        );
        return waitUntil(() => outcome, { intervalMs: 10, message: 'the call has settled' });
    }

    const runInner = () => mongodash.runCronTask('inner');
    const reportOf = (taskId: string) => expect.stringContaining(`The cron task '${taskId}' called runCronTask('inner') while it was running.`);

    describe('before the first await of the handler', () => {
        it.each([1, 2])('is rejected with %i workers', async (cronTaskConcurrency) => {
            await init({ cronTaskConcurrency });
            await mongodash.cronTask('outer', distantFuture, () => runInner());

            expect(await outcomeOf(mongodash.runCronTask('outer'))).toBe(NESTED_CALL_ERROR);

            const cronTasks: Collection<any> = mongodash.getCollection('cronTasks');
            expect((await cronTasks.findOne({ _id: 'outer' })).lockedTill).toBeNull();
            expect(events).toEqual([]);
            expect(await outcomeOf(runInner())).toBe('resolved');
            expect(errors).toEqual([]);
        });
    });

    describe('later in the handler', () => {
        const waitingHandlers: Record<string, () => Promise<unknown>> = {
            'after an await': async () => {
                await null;
                await runInner();
            },
            'after a timer': async () => {
                await wait(1);
                await runInner();
            },
            'after a database query': async () => {
                await mongodash.getCollection('anything').findOne({});
                await runInner();
            },
            'in a promise chain': () => wait(1).then(runInner),
        };

        it.each(Object.keys(waitingHandlers))('is reported and runs in a free worker (%s)', async (name) => {
            await init({ cronTaskConcurrency: 2 });
            await mongodash.cronTask('outer', distantFuture, () => waitingHandlers[name]());

            expect(await outcomeOf(mongodash.runCronTask('outer'))).toBe('resolved');
            expect(events).toEqual(['inner ran']);
            expect(errors).toEqual([reportOf('outer')]);
        });

        it('is reported while the handler waits for it without a free worker, and is not rejected', async () => {
            await init();
            let stopWaiting!: () => void;
            const isLongEnough = new Promise<void>((resolve) => (stopWaiting = resolve));
            await mongodash.cronTask('outer', distantFuture, async () => {
                await wait(1);
                await Promise.race([runInner(), isLongEnough]);
                events.push('outer ended');
            });

            const outer = outcomeOf(mongodash.runCronTask('outer'));
            await waitUntil(() => errors.length > 0, { intervalMs: 5, message: 'the call is reported' });
            stopWaiting();

            expect(await outer).toBe('resolved');
            await waitUntil(() => events.length === 2, { intervalMs: 5, message: 'the called task has run' });
            expect(events).toEqual(['outer ended', 'inner ran']);
            expect(errors).toEqual([reportOf('outer')]);
        });

        it('is reported also when the handler does not wait for it', async () => {
            await init();
            let nested!: Promise<string>;
            await mongodash.cronTask('outer', distantFuture, async () => {
                await wait(1);
                nested = outcomeOf(runInner());
            });

            expect(await outcomeOf(mongodash.runCronTask('outer'))).toBe('resolved');
            expect(await nested).toBe('resolved');
            expect(errors).toEqual([reportOf('outer')]);
        });

        it('is reported once for every calling task', async () => {
            await init({ cronTaskConcurrency: 2 });
            for (const taskId of ['first', 'second']) {
                await mongodash.cronTask(taskId, distantFuture, async () => {
                    await wait(1);
                    await runInner();
                    await runInner();
                });
            }

            for (const taskId of ['first', 'second', 'first']) await mongodash.runCronTask(taskId);

            expect(events).toHaveLength(6);
            expect(errors).toEqual([reportOf('first'), reportOf('second')]);
        });

        it('says what to do', async () => {
            await init({ cronTaskConcurrency: 2 });
            await mongodash.cronTask('outer', distantFuture, () => wait(1).then(runInner));

            await mongodash.runCronTask('outer');

            expect(errors[0]).toMatch(/waits for that call and no other worker is free.*scheduleCronTaskImmediately\(\).*3\.0 rejects such calls/);
        });
    });

    describe('is not reported', () => {
        afterEach(() => expect(errors).toEqual([]));

        it('from outside while another task is running', async () => {
            await init({ cronTaskConcurrency: 2 });
            let finishOuter!: () => void;
            await mongodash.cronTask('outer', distantFuture, () => new Promise<void>((resolve) => (finishOuter = resolve)));
            const outer = mongodash.runCronTask('outer');
            await waitUntil(() => finishOuter, { intervalMs: 10 });

            expect(await outcomeOf(runInner())).toBe('resolved');

            finishOuter();
            await outer;
        });

        it('from a reactive task', async () => {
            await init();
            let outcome: string | undefined;
            await mongodash.reactiveTask({
                collection: 'source',
                task: 'reactive',
                debounce: 0,
                handler: async () => {
                    outcome = await outcomeOf(runInner());
                },
            });
            await mongodash.startReactiveTasks();
            await mongodash.getCollection<any>('source').insertOne({ _id: 'doc' });

            expect(await waitUntil(() => outcome, { timeoutMs: 10000, message: 'the reactive task has run' })).toBe('resolved');
        });

        it('from code that a handler started and that outlives it', async () => {
            await init();
            let continueLater!: () => void;
            let later!: Promise<void>;
            await mongodash.cronTask('outer', distantFuture, async () => {
                later = new Promise<void>((resolve) => (continueLater = resolve)).then(runInner);
            });
            await mongodash.runCronTask('outer');

            continueLater();
            expect(await outcomeOf(later)).toBe('resolved');
        });

        it('from code that a failed handler started', async () => {
            await init();
            let continueLater!: () => void;
            let later!: Promise<void>;
            await mongodash.cronTask('outer', distantFuture, async () => {
                later = new Promise<void>((resolve) => (continueLater = resolve)).then(runInner);
                throw new Error('failed');
            });
            expect(await outcomeOf(mongodash.runCronTask('outer'))).toBe('failed');

            continueLater();
            expect(await outcomeOf(later)).toBe('resolved');
        });

        it('from onInfo when another task has finished', async () => {
            await init();
            let chained: Promise<void> | undefined;
            onInfo = ({ code, taskId }) => {
                if (code === mongodash.CODE_CRON_TASK_FINISHED && taskId === 'outer') chained = runInner();
            };
            await mongodash.cronTask('outer', distantFuture, async () => wait(1));
            await mongodash.runCronTask('outer');

            expect(await outcomeOf(chained!)).toBe('resolved');
        });

        it('from code that onInfo started before the handler', async () => {
            await init({ cronTaskConcurrency: 2 });
            let chained: Promise<string> | undefined;
            onInfo = ({ code, taskId }) => {
                if (code === mongodash.CODE_CRON_TASK_STARTED && taskId === 'outer') chained = outcomeOf(wait(1).then(runInner));
            };
            await mongodash.cronTask('outer', distantFuture, async () => void (await chained));
            await mongodash.runCronTask('outer');

            expect(await chained).toBe('resolved');
        });

        it('from onInfo when another task starts, where it is rejected', async () => {
            await init();
            let chained: Promise<string> | undefined;
            onInfo = ({ code, taskId }) => {
                if (code === mongodash.CODE_CRON_TASK_STARTED && taskId === 'outer') chained = outcomeOf(runInner());
            };
            await mongodash.cronTask('outer', distantFuture, async () => undefined);
            await mongodash.runCronTask('outer');

            expect(await chained).toBe(NESTED_CALL_ERROR);
        });
    });
});
