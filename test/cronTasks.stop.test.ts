import { noop, times, uniqueId } from 'lodash';
import { CODE_CRON_TASK_STARTED } from '../src';
import { getNewInstance, Instance, wait, waitUntil } from './testHelpers';

jest.setTimeout(20_000);

interface CronDocument {
    _id: string;
    lockedTill: Date | null;
    runLog: Array<{ finishedAt: Date | null; error: string | null }>;
}

function makeBlockedTask(outcome: () => void = noop) {
    let release: () => void = noop;
    const released = new Promise<void>((resolve) => (release = resolve));
    const task = {
        id: uniqueId('stop-task-'),
        runs: 0,
        finished: 0,
        release,
        handler: async () => {
            task.runs++;
            await released;
            task.finished++;
            outcome();
        },
    };
    return task;
}

const throwClosedClientError = () => {
    throw Object.assign(new Error('Client was closed'), { name: 'MongoClientClosedError' });
};

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);

describe('the promise returned by stopCronTasks', () => {
    let instance: Instance;
    let errors: Error[];

    const start = async (cronTaskConcurrency = 1, options: Parameters<Instance['initInstance']>[0] = {}) => {
        errors = [];
        instance = getNewInstance();
        await instance.initInstance({ cronTaskConcurrency, onError: (error) => errors.push(error), onInfo: noop, ...options });
    };
    const getDocuments = () => instance.mongodash.getCollection<CronDocument>('cronTasks').find({}).toArray();
    const runNow = async (...tasks: ReturnType<typeof makeBlockedTask>[]) => {
        for (const { id, handler } of tasks) {
            await instance.mongodash.cronTask(id, inAnHour, handler);
            await instance.mongodash.scheduleCronTaskImmediately(id);
        }
        await waitUntil(() => tasks.every(({ runs }) => runs === 1), { message: 'every task is running' });
    };
    const trackResolution = (promise: Promise<void>) => {
        const tracked = { resolved: false };
        promise.then(() => (tracked.resolved = true));
        return tracked;
    };

    afterEach(() => instance.cleanUpInstance());

    it('waits for the running task and its database write', async () => {
        await start();
        const task = makeBlockedTask();
        await runNow(task);

        const stopped = instance.mongodash.stopCronTasks();
        const tracked = trackResolution(stopped);
        await getDocuments();
        expect(tracked.resolved).toBe(false);

        task.release();
        await stopped;
        expect(task.finished).toBe(1);
        const [document] = await getDocuments();
        expect(document.lockedTill).toBeNull();
        expect(document.runLog[0].finishedAt).toBeInstanceOf(Date);
        expect(errors).toEqual([]);
    });

    it('waits for all tasks that run in parallel', async () => {
        await start(3);
        const tasks = times(3, () => makeBlockedTask());
        await runNow(...tasks);

        const stopped = instance.mongodash.stopCronTasks();
        const tracked = trackResolution(stopped);
        tasks[0].release();
        tasks[1].release();
        await waitUntil(async () => (await getDocuments()).filter(({ lockedTill }) => lockedTill === null).length === 2, {
            message: 'two tasks are done',
        });
        expect(tracked.resolved).toBe(false);

        tasks[2].release();
        await stopped;
        expect(tasks.map(({ finished }) => finished)).toEqual([1, 1, 1]);
    });

    it('waits also when called again while the first call is pending', async () => {
        await start();
        const task = makeBlockedTask();
        await runNow(task);

        instance.mongodash.stopCronTasks();
        const second = instance.mongodash.stopCronTasks();
        const tracked = trackResolution(second);
        await getDocuments();
        expect(tracked.resolved).toBe(false);

        task.release();
        await second;
        expect(task.finished).toBe(1);
    });

    it('resolves when a running task fails and reports the error', async () => {
        await start();
        const task = makeBlockedTask(() => {
            throw new Error('task failed');
        });
        await runNow(task);

        const stopped = instance.mongodash.stopCronTasks();
        task.release();
        await expect(stopped).resolves.toBeUndefined();
        expect(errors.map(({ message }) => message)).toEqual(['task failed']);
    });

    it('resolves when nothing has been started', async () => {
        await start();
        await expect(instance.mongodash.stopCronTasks()).resolves.toBeUndefined();
        await expect(instance.mongodash.stopCronTasks()).resolves.toBeUndefined();
    });

    it('resolves before init and during init', async () => {
        instance = getNewInstance();
        await expect(instance.mongodash.stopCronTasks()).resolves.toBeUndefined();
        const init = instance.initInstance({ onInfo: noop });
        await expect(instance.mongodash.stopCronTasks()).resolves.toBeUndefined();
        await init;
        await expect(instance.mongodash.stopCronTasks()).resolves.toBeUndefined();
    });

    it('covers a stop that follows a restart of a draining scheduler, and cron can start again', async () => {
        await start();
        const running = makeBlockedTask();
        const next = makeBlockedTask();
        await runNow(running);

        instance.mongodash.stopCronTasks();
        instance.mongodash.startCronTasks();
        const stopped = instance.mongodash.stopCronTasks();
        await instance.mongodash.cronTask(next.id, inAnHour, next.handler);
        await instance.mongodash.scheduleCronTaskImmediately(next.id);
        running.release();
        await stopped;
        expect(running.finished).toBe(1);
        expect(next.runs).toBe(0);

        next.release();
        instance.mongodash.startCronTasks();
        await waitUntil(() => next.finished === 1, { message: 'the second task ran after the restart' });
        await instance.mongodash.stopCronTasks();
        expect(running.runs).toBe(1);
        expect(errors).toEqual([]);
    });

    describe('with a runCronTask() that waits for a free worker', () => {
        let running: ReturnType<typeof makeBlockedTask>;
        let waiting: ReturnType<typeof makeBlockedTask>;
        let stoppedError: Error;

        beforeEach(async () => {
            await start();
            running = makeBlockedTask();
            waiting = makeBlockedTask();
            waiting.release();
            stoppedError = new Error(`The cron tasks were stopped before the task '${waiting.id}' could start.`);
            await instance.mongodash.cronTask(waiting.id, inAnHour, waiting.handler);
            await runNow(running);
        });

        afterEach(() => running.release());

        it('rejects the call, and a call after the stop works', async () => {
            const { mongodash } = instance;
            const before = mongodash.runCronTask(waiting.id);

            const stopped = mongodash.stopCronTasks();
            await expect(before).rejects.toEqual(stoppedError);
            const after = mongodash.runCronTask(waiting.id);
            running.release();
            await stopped;
            await after;

            expect(waiting.runs).toBe(1);
        });

        it('rejects a call that came after the first stop when cron is stopped again', async () => {
            const { mongodash } = instance;
            const firstStop = mongodash.stopCronTasks();
            const call = mongodash.runCronTask(waiting.id);

            const secondStop = mongodash.stopCronTasks();

            await expect(call).rejects.toEqual(stoppedError);
            running.release();
            await Promise.all([firstStop, secondStop]);
            expect(waiting.runs).toBe(0);
        });

        it('finishes the running task also when the app does not wait for the call', async () => {
            void instance.mongodash.runCronTask(waiting.id);

            const stopped = instance.mongodash.stopCronTasks();
            await getDocuments();
            running.release();
            await stopped;

            // Jest fails a test that leaves an unhandled rejection.
            expect(running.finished).toBe(1);
        });

        it('does not hide a rejection for another reason from an app that does not wait for the call', async () => {
            await instance.mongodash.getCollection<CronDocument>('cronTasks').updateOne({ _id: waiting.id }, { $set: { lockedTill: inAnHour() } });
            const call = instance.mongodash.runCronTask(waiting.id);
            const handleRejection = jest.spyOn(call, 'catch');

            running.release();

            await expect(call).rejects.toThrow('is locked right now');
            expect(handleRejection).not.toHaveBeenCalled();
        });

        it('does not block the stop of a reactive task that waits for the call', async () => {
            const { mongodash } = instance;
            let call: Promise<void> | undefined;
            await mongodash.reactiveTask({
                task: 'reactive-task',
                collection: 'documents',
                debounce: 0,
                handler: () => (call = mongodash.runCronTask(waiting.id)),
            });
            await mongodash.startReactiveTasks();
            await mongodash.getCollection('documents').insertOne({});
            await waitUntil(() => call !== undefined, { timeoutMs: 10_000, message: 'the reactive task waits for the cron task' });

            const stopped = Promise.all([mongodash.stopReactiveTasks(), mongodash.stopCronTasks()]);
            running.release();
            await stopped;

            await expect(call).rejects.toEqual(stoppedError);
            expect(waiting.runs).toBe(0);
        });
    });

    it('leaves a runCronTask() alone that comes right after the stop, whatever the worker is doing', async () => {
        await start();
        const { mongodash } = instance;
        const task = makeBlockedTask();
        task.release();
        await mongodash.cronTask(task.id, inAnHour, task.handler);

        for (const microtasks of times(10)) {
            mongodash.startCronTasks();
            for (let i = 0; i < microtasks; i++) await undefined;
            void mongodash.stopCronTasks();
            await mongodash.runCronTask(task.id);
        }

        expect(task.runs).toBe(10);
    });

    it('waits for the new run when cron was restarted before the drain ended', async () => {
        await start();
        const running = makeBlockedTask();
        const next = makeBlockedTask();
        await runNow(running);

        instance.mongodash.stopCronTasks();
        instance.mongodash.startCronTasks();
        running.release();
        await runNow(next);

        const stopped = instance.mongodash.stopCronTasks();
        const tracked = trackResolution(stopped);
        await getDocuments();
        expect(tracked.resolved).toBe(false);
        next.release();
        await stopped;
        expect(next.finished).toBe(1);
    });

    it('never runs more tasks at once than cronTaskConcurrency, also after a stop and a start during a run', async () => {
        await start();
        const running = makeBlockedTask();
        const next = makeBlockedTask();
        await instance.mongodash.cronTask(next.id, inAnHour, next.handler);
        await runNow(running);

        instance.mongodash.stopCronTasks();
        instance.mongodash.startCronTasks();
        await instance.mongodash.scheduleCronTaskImmediately(next.id);
        for (let i = 0; i < 20; i++) await getDocuments();
        expect(next.runs).toBe(0);

        running.release();
        next.release();
        await waitUntil(() => next.finished === 1, { message: 'the second task ran after the first one' });
        expect(errors).toEqual([]);
    });

    it('resolves at once inside a cron task, which would wait for itself', async () => {
        await start();
        const { mongodash } = instance;
        let runs = 0;
        await mongodash.cronTask('only once', inAnHour, async () => {
            runs++;
            await mongodash.stopCronTasks();
        });
        await mongodash.cronTask('another', inAnHour, async () => void runs++);
        await mongodash.scheduleCronTaskImmediately('only once');
        await waitUntil(async () => (await getDocuments()).some(({ runLog }) => runLog[0]?.finishedAt), { message: 'the task has ended' });

        await mongodash.stopCronTasks();
        await mongodash.scheduleCronTaskImmediately('another');
        expect(runs).toBe(1);
        expect(errors).toEqual([]);
    });

    it.each(['cronTaskCaller', 'taskCaller'])('resolves at once in %s, for which the run waits', async (option) => {
        let isCallerDone = false;
        const caller = async (task: () => Promise<unknown>) => {
            await instance.mongodash.stopCronTasks();
            await task();
            await instance.mongodash.stopCronTasks();
            isCallerDone = true;
        };
        await start(1, { [option]: caller });
        await instance.mongodash.cronTask('task', inAnHour, noop);
        await instance.mongodash.scheduleCronTaskImmediately('task');
        await waitUntil(() => isCallerDone, { message: 'the caller has ended' });

        await instance.mongodash.stopCronTasks();
        const [{ runLog }] = await getDocuments();
        expect(runLog[0].finishedAt).toBeInstanceOf(Date);
        expect(errors).toEqual([]);
    });

    describe('with a database that does not answer', () => {
        const LIMIT_MS = 2000;

        /** The next request of this kind reaches the server, but its answer comes only after the release. */
        async function holdNext(method: 'findOneAndUpdate' | 'findOne', outcome: () => void = noop) {
            const collection = instance.mongodash.getCollection<CronDocument>('cronTasks') as any;
            const original = collection[method];
            let release: () => void = noop;
            const released = new Promise<void>((resolve) => (release = resolve));
            const held = { isWaiting: false, release };
            collection[method] = async (...args: unknown[]) => {
                collection[method] = original;
                const result = await original.apply(collection, args);
                held.isWaiting = true;
                await released;
                outcome();
                return result;
            };
            return held;
        }

        it('waits only a short time for a poll, and its late answer starts nothing', async () => {
            await start();
            const { mongodash } = instance;
            const task = makeBlockedTask();
            task.release();
            await mongodash.cronTask(task.id, inAnHour, task.handler);
            const claim = await holdNext('findOneAndUpdate');
            await mongodash.scheduleCronTaskImmediately(task.id);
            await waitUntil(() => claim.isWaiting, { message: 'the claim waits for the answer' });

            const stoppedAt = Date.now();
            await mongodash.stopCronTasks();
            expect(Date.now() - stoppedAt).toBeGreaterThan(LIMIT_MS / 2);
            expect(Date.now() - stoppedAt).toBeLessThan(3 * LIMIT_MS);

            claim.release();
            await waitUntil(async () => (await getDocuments())[0].lockedTill === null, { message: 'the claim is taken back' });
            expect(await getDocuments()).toEqual([expect.objectContaining({ runImmediately: true, runLog: [] })]);
            expect(task.runs).toBe(0);

            mongodash.startCronTasks();
            await waitUntil(() => task.finished === 1, { message: 'the task runs after the next start' });
            expect(errors).toEqual([]);
        });

        it.each([
            ['during', false],
            ['after', true],
        ])('rejects a runCronTask() when the answer to its claim comes %s the stop', async (_name, isLate) => {
            await start();
            const { mongodash } = instance;
            const task = makeBlockedTask();
            task.release();
            await mongodash.cronTask(task.id, inAnHour, task.handler);
            const claim = await holdNext('findOneAndUpdate');
            const run = mongodash.runCronTask(task.id).catch((error) => error.message);
            await waitUntil(() => claim.isWaiting, { message: 'the claim waits for the answer' });

            const stopped = mongodash.stopCronTasks();
            if (isLate) await stopped;
            claim.release();

            expect(await run).toBe(`The cron tasks were stopped before the task '${task.id}' could start.`);
            await stopped;
            expect(task.runs).toBe(0);
            expect(await getDocuments()).toEqual([expect.objectContaining({ lockedTill: null, runLog: [] })]);
        });

        it('reports the late error of a poll that has another reason than the closed client', async () => {
            await start();
            const { mongodash } = instance;
            const poll = await holdNext('findOneAndUpdate', () => {
                throw new Error('late failure');
            });
            await mongodash.cronTask('task', inAnHour, noop);
            await waitUntil(() => poll.isWaiting, { message: 'the scheduler polls' });

            await mongodash.stopCronTasks();
            poll.release();

            await waitUntil(() => errors.length > 0, { message: 'the error is reported' });
            expect(errors.map(({ message }) => message)).toEqual(['late failure']);
        });

        it('waits for a task that was just about to start', async () => {
            let stopped: Promise<void> | undefined;
            const onInfo = ({ code, taskId }: { code: string; taskId?: string }) => {
                if (code === CODE_CRON_TASK_STARTED && taskId) stopped = instance.mongodash.stopCronTasks();
            };
            await start(1, { onInfo } as any);
            const task = makeBlockedTask();
            await runNow(task);
            const tracked = trackResolution(stopped!);

            await wait(1.5 * LIMIT_MS);
            expect(tracked.resolved).toBe(false);
            task.release();
            await stopped;

            expect(task.finished).toBe(1);
        });

        it('does not end the process when nobody waits for such a call and the client is closed after the stop', async () => {
            await start();
            const { mongodash } = instance;
            const task = makeBlockedTask();
            await mongodash.cronTask(task.id, inAnHour, task.handler);
            const claim = await holdNext('findOneAndUpdate', throwClosedClientError);
            void mongodash.runCronTask(task.id);
            await waitUntil(() => claim.isWaiting, { message: 'the claim waits for the answer' });

            await mongodash.stopCronTasks();
            claim.release();

            // Jest fails a test that leaves an unhandled rejection.
            await waitUntil(async () => (await getDocuments())[0].lockedTill === null, { message: 'the claim is taken back' });
        });

        it.each([
            ['claim', 'findOneAndUpdate'],
            ['question for the next due time', 'findOne'],
        ] as const)('waits for a running task however long a %s hangs, and does not report the late error of a closed client', async (_name, method) => {
            await start(2);
            const { mongodash } = instance;
            const running = makeBlockedTask();
            await runNow(running);
            const answer = await holdNext(method, throwClosedClientError);
            await waitUntil(() => answer.isWaiting, { timeoutMs: 10_000, message: 'the other worker polls' });

            const stopped = mongodash.stopCronTasks();
            const tracked = trackResolution(stopped);
            await wait(1.5 * LIMIT_MS);
            expect(tracked.resolved).toBe(false);
            running.release();
            await stopped;
            answer.release();
            await getDocuments();

            expect(running.finished).toBe(1);
            expect(errors).toEqual([]);
        });
    });
});
