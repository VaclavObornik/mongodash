import { noop, times, uniqueId } from 'lodash';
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

    it('keeps a queued runCronTask waiting when cron is stopped again during the drain', async () => {
        await start();
        const running = makeBlockedTask();
        const queued = makeBlockedTask();
        queued.release();
        await instance.mongodash.cronTask(queued.id, inAnHour, queued.handler);
        await runNow(running);

        instance.mongodash.stopCronTasks();
        const queuedRun = instance.mongodash.runCronTask(queued.id);
        const stopped = instance.mongodash.stopCronTasks();
        running.release();
        await stopped;
        for (let i = 0; i < 10; i++) await getDocuments();
        expect(queued.runs).toBe(0);

        instance.mongodash.startCronTasks();
        await queuedRun;
        expect(queued.runs).toBe(1);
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

        /** The next claim reaches the server, but its answer comes only after the release. */
        async function holdNextClaim(outcome: () => void = noop) {
            const collection = instance.mongodash.getCollection<CronDocument>('cronTasks');
            const { findOneAndUpdate } = collection;
            let release: () => void = noop;
            const released = new Promise<void>((resolve) => (release = resolve));
            const held = { isWaiting: false, release };
            collection.findOneAndUpdate = (async (...args: Parameters<typeof findOneAndUpdate>) => {
                collection.findOneAndUpdate = findOneAndUpdate;
                const result = await findOneAndUpdate.apply(collection, args);
                held.isWaiting = true;
                await released;
                outcome();
                return result;
            }) as any;
            return held;
        }

        it('waits only a short time for a poll, and its late answer starts nothing', async () => {
            await start();
            const { mongodash } = instance;
            const task = makeBlockedTask();
            task.release();
            await mongodash.cronTask(task.id, inAnHour, task.handler);
            const claim = await holdNextClaim();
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

        it('rejects a runCronTask() that could not start in that time', async () => {
            await start();
            const { mongodash } = instance;
            const task = makeBlockedTask();
            await mongodash.cronTask(task.id, inAnHour, task.handler);
            const claim = await holdNextClaim();
            const run = mongodash.runCronTask(task.id).catch((error) => error.message);
            await waitUntil(() => claim.isWaiting, { message: 'the claim waits for the answer' });

            await mongodash.stopCronTasks();
            claim.release();

            expect(await run).toBe(`The cron tasks were stopped before the task '${task.id}' could start.`);
            expect(task.runs).toBe(0);
        });

        it('waits for a running task however long a poll hangs, and does not report the late error of a closed client', async () => {
            await start(2);
            const { mongodash } = instance;
            const running = makeBlockedTask();
            await runNow(running);
            const claim = await holdNextClaim(() => {
                throw Object.assign(new Error('Client was closed'), { name: 'MongoClientClosedError' });
            });
            await waitUntil(() => claim.isWaiting, { timeoutMs: 10_000, message: 'the other worker polls' });

            const stopped = mongodash.stopCronTasks();
            const tracked = trackResolution(stopped);
            await wait(1.5 * LIMIT_MS);
            expect(tracked.resolved).toBe(false);
            running.release();
            await stopped;
            claim.release();
            await getDocuments();

            expect(running.finished).toBe(1);
            expect(errors).toEqual([]);
        });
    });
});
