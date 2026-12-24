import { Document } from 'mongodb';
import { createSandbox } from 'sinon';
import { CODE_REACTIVE_TASK_PLANNER_STARTED, CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR } from '../../src';
import { REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

jest.setTimeout(30_000);

describe('reactiveTasks - filter checks that the database cannot run at first', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let errors: string[];
    let infoCodes: string[];
    let onInfo: (code: string) => void;
    let processed: string[];
    /** What happens when mongodash asks the database to check a filter. The planning of tasks is not affected. */
    let answerCheck: () => Promise<void>;
    let planningFails: (ids: unknown[]) => boolean;

    const unavailable = async () => {
        throw Object.assign(new Error('connection closed'), { name: 'MongoNetworkError' });
    };

    beforeEach(async () => {
        instance = getNewInstance();
        errors = [];
        infoCodes = [];
        onInfo = () => {};
        processed = [];
        answerCheck = unavailable;
        planningFails = () => false;
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({
            runCronTasks: false,
            onInfo: ({ code }) => {
                infoCodes.push(code);
                onInfo(code);
            },
        });
        require('../../src/testing').configureForTesting();
        (instance.mongodash._scheduler as any).internalOptions.lockHeartbeatMs = 100;
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
        sandbox.restore();
    });

    const registry = () => instance.mongodash._scheduler.getRegistry();

    const register = async (task: string, filter: Document) => {
        const source = instance.mongodash.getCollection(`${task}Source`);
        const aggregate = source.aggregate.bind(source) as any;
        sandbox.stub(source, 'aggregate').callsFake((pipeline: any, options: any) => {
            if (planningFails(pipeline[0].$match?._id?.$in ?? [])) throw new Error('planning failed');
            const cursor = aggregate(pipeline, options);
            const isCheck = pipeline[0].$match?._id?.$in?.length === 0 && !pipeline.some((stage: Document) => stage.$merge);
            if (!isCheck) return cursor;
            return { toArray: () => answerCheck().then(() => cursor.toArray()) } as any;
        });
        const handler = async ({ docId }: { docId: unknown }) => {
            processed.push(`${task}-${docId}`);
        };
        await instance.mongodash.reactiveTask({ task, collection: `${task}Source`, filter, handler });
    };

    it('starts and runs the task while the check stays impossible', async () => {
        await register('healthy', { a: 1 });
        const checks = sandbox.spy(registry(), 'finishExpressionChecks');
        await instance.mongodash.startReactiveTasks();
        await instance.mongodash.getCollection<any>('healthySource').insertOne({ _id: 'doc', a: 1 });

        await waitUntil(() => processed.length === 1, { timeoutMs: 15000, message: 'the task ran' });
        await waitUntil(() => checks.callCount >= 3, { timeoutMs: 15000, message: 'the check is repeated more than once' });

        expect(registry().hasSkippedChecks).toBe(true);
        expect(errors).toEqual([]);

        const { currentRun } = instance.mongodash._scheduler as any;
        await instance.mongodash.stopReactiveTasks();
        expect(currentRun.checkTimer._destroyed).toBe(true);
    });

    it('repeats the check after the start, takes a wrong filter out and runs the other tasks', async () => {
        await register('broken', { a: { $eqq: 1 } });
        await register('healthy', { a: 1 });
        await instance.mongodash.startReactiveTasks();
        await waitUntil(() => infoCodes.includes(CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR), { timeoutMs: 15000, message: 'the filter stopped the stream' });

        answerCheck = async () => {};
        await waitUntil(() => !registry().hasSkippedChecks, { timeoutMs: 15000, message: 'all the checks have run' });
        await instance.mongodash.getCollection<any>('healthySource').insertOne({ _id: 'doc', a: 1 });
        await waitUntil(() => processed.length === 1, { timeoutMs: 15000, message: 'the other task ran' });

        expect(registry().getTask('broken')).toBeUndefined();
        expect(errors.filter((error) => error.startsWith(`Task 'broken'`))).toEqual([expect.stringContaining('$eqq')]);
        // The running workers still ask for it.
        expect(registry().getEntry('brokenSource').tasks.size).toBe(0);
    });

    it('runs the other tasks at once after a task was taken out, without waiting for the next leader election', async () => {
        await register('broken', { a: { $eqq: 1 } });
        await register('healthy', { a: 1 });
        const { internalOptions } = instance.mongodash._scheduler as any;
        internalOptions.lockHeartbeatMs = 60_000;
        onInfo = (code) => {
            // The election has its interval by now, so this one is only for the checks.
            if (code === CODE_REACTIVE_TASK_PLANNER_STARTED) internalOptions.lockHeartbeatMs = 100;
        };
        await instance.mongodash.startReactiveTasks();
        await waitUntil(() => infoCodes.includes(CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR), { timeoutMs: 15000, message: 'the filter stopped the stream' });
        await instance.mongodash.getCollection<any>('healthySource').insertOne({ _id: 'doc', a: 1 });

        answerCheck = async () => {};
        await waitUntil(() => processed.length > 0, { timeoutMs: 15000, message: 'the healthy task ran' });

        expect(processed).toEqual(['healthy-doc']);
    });

    it('does not run for the lead any more when the last task was taken out', async () => {
        await register('broken', { a: { $eqq: 1 } });
        await instance.mongodash.startReactiveTasks();
        answerCheck = async () => {};
        await waitUntil(() => registry().getAllTasks().length === 0, { timeoutMs: 15000, message: 'the task was taken out' });

        const { leaderElector } = instance.mongodash._scheduler as any;
        const globals = instance.mongodash.getCollection<any>('_mongodash_globals');
        const rounds = sandbox.spy(leaderElector, 'runElectionRound');
        await waitUntil(() => rounds.callCount === 2, { message: 'the first round without a task is over' });
        const acquisitions = sandbox.spy(leaderElector.globalsCollection, 'findOneAndUpdate');
        await waitUntil(() => rounds.callCount === 4, { message: 'two more rounds' });

        expect([leaderElector.isLeader, acquisitions.callCount]).toEqual([false, 0]);
        expect(await globals.findOne({ _id: REACTIVE_TASK_META_DOC_ID })).not.toHaveProperty('lock');
    });

    it('misses no change below the checkpoint of an unfinished scan, made while no stream could open', async () => {
        await register('broken', { a: { $eqq: 1 } });
        await register('healthy', { a: 1 });
        const { internalOptions } = instance.mongodash._scheduler as any;
        internalOptions.batchSize = 1;
        const source = instance.mongodash.getCollection<any>('healthySource');
        await source.insertMany(['1', '2', '3'].map((_id) => ({ _id, a: 1 })));
        planningFails = (ids) => ids.includes('3');
        await instance.mongodash.startReactiveTasks();
        await waitUntil(() => processed.length === 2, { timeoutMs: 15000, message: 'the scanned documents were processed' });
        await source.updateOne({ _id: '1' }, { $set: { b: 1 } });
        await waitUntil(() => infoCodes.filter((code) => code === CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR).length > 1, {
            timeoutMs: 15000,
            message: 'the stream failed again',
        });
        expect(processed.sort()).toEqual(['healthy-1', 'healthy-2']);

        planningFails = () => false;
        answerCheck = async () => {};
        await waitUntil(() => processed.length === 4, { timeoutMs: 15000, message: 'the change and the rest of the scan were processed' });

        expect(processed.sort()).toEqual(['healthy-1', 'healthy-1', 'healthy-2', 'healthy-3']);
    });

    it('lets a stop wait for a running check, but not longer than for other database work', async () => {
        await register('healthy', { a: 1 });
        await instance.mongodash.startReactiveTasks();
        let finishCheck: (() => void) | undefined;
        answerCheck = () => new Promise<void>((resolve) => (finishCheck = resolve));
        await waitUntil(() => finishCheck !== undefined, { timeoutMs: 15000, message: 'the late check began' });

        const stopBegan = Date.now();
        await instance.mongodash.stopReactiveTasks();
        finishCheck!();

        expect(Date.now() - stopBegan).toBeGreaterThan(1900);
    });

    it('lets a new start wait for the check that a stopped start has left behind', async () => {
        await register('broken', { a: { $eqq: 1 } });
        await register('healthy', { a: 1 });
        const checks = sandbox.spy(registry(), 'finishExpressionChecks');
        let finishCheck = () => {};
        const pendingCheck = new Promise<void>((resolve) => (finishCheck = resolve));
        let isPending = false;
        answerCheck = () => {
            isPending = true;
            return pendingCheck;
        };
        const firstStart = instance.mongodash.startReactiveTasks();
        await waitUntil(() => isPending, { message: 'the first start checks the filters' });
        await instance.mongodash.stopReactiveTasks();
        answerCheck = unavailable;
        await register('late', { a: { $eqqq: 1 } });
        answerCheck = async () => {};

        const tasksOfPlanner: string[][] = [];
        onInfo = (code) => {
            if (code !== CODE_REACTIVE_TASK_PLANNER_STARTED) return;
            tasksOfPlanner.push(
                registry()
                    .getAllTasks()
                    .map(({ task }) => task),
            );
        };
        const secondStart = instance.mongodash.startReactiveTasks();
        await waitUntil(() => checks.callCount === 2, { message: 'the second start checks the filters' });
        const isWaiting = await Promise.race([
            checks.secondCall.returnValue.then(() => false),
            new Promise<boolean>((resolve) => setImmediate(() => resolve(true))),
        ]);
        finishCheck();
        await Promise.all([firstStart, secondStart]);
        await instance.mongodash.getCollection<any>('healthySource').insertOne({ _id: 'doc', a: 1 });
        await waitUntil(() => processed.length === 1, { timeoutMs: 15000, message: 'the healthy task ran' });

        expect(isWaiting).toBe(true);
        expect(tasksOfPlanner[0]).toEqual(['healthy']);
        expect(errors.sort()).toEqual([expect.stringMatching(/Task 'broken'.*\$eqq/), expect.stringMatching(/Task 'late'.*\$eqqq/)]);
        expect(infoCodes).not.toContain(CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR);
    });
});
