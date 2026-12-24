import { Collection } from 'mongodb';
import { getNewInstance, Instance, wait, waitUntil } from './testHelpers';

jest.setTimeout(20_000);

const NESTED_CALL_ERROR = 'It is not possible to call runCronTask inside another running task. Use the scheduleCronTaskImmediately() function instead.';
const distantFuture = () => new Date('2100-01-01');

describe('runCronTask called from other tasks', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let errors: Error[];
    let onInfo: (info: { code: string; taskId?: string }) => void;
    let innerRuns: number;

    async function init(options: Parameters<Instance['initInstance']>[0] = {}) {
        await instance.initInstance({ runCronTasks: false, onInfo: (info: any) => onInfo(info), ...options });
        await mongodash.cronTask('inner', distantFuture, async () => {
            innerRuns++;
        });
    }

    beforeEach(() => {
        errors = [];
        onInfo = () => undefined;
        innerRuns = 0;
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError((error) => errors.push(error));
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

    const steps: Record<string, (nestedCall: () => Promise<void>) => Promise<void>> = {
        'at the start of the handler': (nestedCall) => nestedCall(),
        'after an await': async (nestedCall) => {
            await null;
            await nestedCall();
        },
        'after a timer': async (nestedCall) => {
            await wait(1);
            await nestedCall();
        },
        'after a database query': async (nestedCall) => {
            await mongodash.getCollection('anything').findOne({});
            await nestedCall();
        },
        'in a promise chain': (nestedCall) => wait(1).then(nestedCall),
    };

    describe.each([1, 2, 3])('with cronTaskConcurrency %i', (cronTaskConcurrency) => {
        beforeEach(() => init({ cronTaskConcurrency }));

        it.each(Object.keys(steps))('rejects a nested call %s', async (step) => {
            await mongodash.cronTask('outer', distantFuture, () => steps[step](() => mongodash.runCronTask('inner')));

            expect(await outcomeOf(mongodash.runCronTask('outer'))).toBe(NESTED_CALL_ERROR);
            expect(innerRuns).toBe(0);

            const cronTasks: Collection<any> = mongodash.getCollection('cronTasks');
            expect((await cronTasks.findOne({ _id: 'outer' })).lockedTill).toBeNull();
            expect(await outcomeOf(mongodash.runCronTask('inner'))).toBe('resolved');
        });
    });

    it('rejects also a nested call that the handler does not wait for', async () => {
        await init();
        let nested!: Promise<string>;
        await mongodash.cronTask('outer', distantFuture, async () => {
            await wait(1);
            nested = outcomeOf(mongodash.runCronTask('inner'));
        });

        expect(await outcomeOf(mongodash.runCronTask('outer'))).toBe('resolved');
        expect(await nested).toBe(NESTED_CALL_ERROR);
        expect(innerRuns).toBe(0);
    });

    it('a nested call does not stop the other tasks', async () => {
        await init({ runCronTasks: true });
        let otherRuns = 0;
        await mongodash.cronTask(
            'other',
            () => 10,
            async () => void otherRuns++,
        );
        let outerRuns = 0;
        await mongodash.cronTask(
            'outer',
            () => (outerRuns ? distantFuture() : new Date()),
            async () => {
                outerRuns++;
                await wait(1);
                await mongodash.runCronTask('inner');
            },
        );

        await waitUntil(() => errors.length > 0, { intervalMs: 10, message: 'the nested call is reported' });
        const runsUntilError = otherRuns;
        await waitUntil(() => otherRuns > runsUntilError + 2, { intervalMs: 10, message: 'the other task runs on' });
        expect(errors.map(({ message }) => message)).toEqual([NESTED_CALL_ERROR]);
    });

    it('rejects also a call in the interval function that computes the next run', async () => {
        await init({ runCronTasks: true });
        let intervals = 0;
        let otherRuns = 0;
        await mongodash.cronTask(
            'outer',
            async () => {
                if (++intervals > 1) await mongodash.runCronTask('inner');
                return distantFuture();
            },
            async () => undefined,
        );
        await mongodash.scheduleCronTaskImmediately('outer');
        await waitUntil(() => errors.length > 0, { intervalMs: 10, message: 'the nested call is reported' });
        await mongodash.cronTask(
            'other',
            () => 10,
            async () => void otherRuns++,
        );

        await waitUntil(() => otherRuns > 2, { intervalMs: 10, message: 'the other task runs' });
        expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining(NESTED_CALL_ERROR)]);
        expect(innerRuns).toBe(0);
        expect(await outcomeOf(mongodash.stopCronTasks())).toBe('resolved');
    });

    it('rejects also a call in cronTaskCaller, which the run waits for', async () => {
        await init({
            cronTaskCaller: async (task) => {
                const result = await task();
                await mongodash.runCronTask('inner');
                return result;
            },
        });
        let outerRuns = 0;
        await mongodash.cronTask('outer', distantFuture, async () => void outerRuns++);

        expect(await outcomeOf(mongodash.runCronTask('outer'))).toBe('resolved');
        await waitUntil(() => errors.length > 0, { intervalMs: 10, message: 'the nested call is reported' });
        expect(errors.map(({ message }) => message)).toEqual([NESTED_CALL_ERROR]);
        expect([outerRuns, innerRuns]).toEqual([1, 0]);
    });

    describe('still works', () => {
        it('from outside while another task is running', async () => {
            await init({ cronTaskConcurrency: 2 });
            let finishOuter!: () => void;
            let outerStarted = false;
            await mongodash.cronTask('outer', distantFuture, () => {
                outerStarted = true;
                return new Promise<void>((resolve) => (finishOuter = resolve));
            });
            const outer = mongodash.runCronTask('outer');
            await waitUntil(() => outerStarted, { intervalMs: 10 });

            expect(await outcomeOf(mongodash.runCronTask('inner'))).toBe('resolved');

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
                    outcome = await outcomeOf(mongodash.runCronTask('inner'));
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
                later = new Promise<void>((resolve) => (continueLater = resolve)).then(() => mongodash.runCronTask('inner'));
            });
            await mongodash.runCronTask('outer');

            continueLater();
            expect(await outcomeOf(later)).toBe('resolved');
            expect(innerRuns).toBe(1);
        });

        it('from code that a failed handler started', async () => {
            await init();
            let continueLater!: () => void;
            let later!: Promise<void>;
            await mongodash.cronTask('outer', distantFuture, async () => {
                later = new Promise<void>((resolve) => (continueLater = resolve)).then(() => mongodash.runCronTask('inner'));
                throw new Error('failed');
            });
            expect(await outcomeOf(mongodash.runCronTask('outer'))).toBe('failed');

            continueLater();
            expect(await outcomeOf(later)).toBe('resolved');
        });

        it('from onError when the interval function of another task fails', async () => {
            await init();
            let chained: Promise<string> | undefined;
            instance.setOnError((error) => {
                if (error.message.includes('no interval')) chained = outcomeOf(mongodash.runCronTask('inner'));
            });
            let isRegistered = false;
            const interval = () => {
                if (isRegistered) throw new Error('no interval');
                return distantFuture();
            };
            await mongodash.cronTask('outer', interval, async () => undefined);
            isRegistered = true;
            await mongodash.runCronTask('outer');

            expect(await chained).toBe('resolved');
        });

        it('from onInfo when another task starts', async () => {
            await init();
            let chained: Promise<string> | undefined;
            onInfo = ({ code, taskId }) => {
                if (code === mongodash.CODE_CRON_TASK_STARTED && taskId === 'outer') chained = outcomeOf(mongodash.runCronTask('inner'));
            };
            await mongodash.cronTask('outer', distantFuture, async () => undefined);
            await mongodash.runCronTask('outer');

            expect(await chained).toBe('resolved');
        });

        it('from onInfo when another task has finished', async () => {
            await init();
            let chained: Promise<void> | undefined;
            onInfo = ({ code, taskId }) => {
                if (code === mongodash.CODE_CRON_TASK_FINISHED && taskId === 'outer') chained = mongodash.runCronTask('inner');
            };
            await mongodash.cronTask('outer', distantFuture, async () => wait(1));
            await mongodash.runCronTask('outer');

            expect(await outcomeOf(chained!)).toBe('resolved');
        });
    });
});
