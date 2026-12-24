import { Collection } from 'mongodb';
import * as Mongodash from '../../src';
import { createGate, getNewInstance, wait, waitUntil } from '../testHelpers';

jest.setTimeout(30_000);

const {
    CODE_REACTIVE_TASK_FAILED: RUN_FAILED,
    CODE_REACTIVE_TASK_FINISHED: RUN_FINISHED,
    CODE_REACTIVE_TASK_LOCK_LOST: LOCK_LOST,
    CODE_REACTIVE_TASK_STARTED: RUN_STARTED,
    CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED: SCAN_STARTED,
    CODE_REACTIVE_TASK_PLANNER_STARTED: STARTED,
    CODE_REACTIVE_TASK_PLANNER_STOPPED: STOPPED,
    CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR: STREAM_ERROR,
} = Mongodash;

describe('Reactive tasks - events', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof Mongodash;
    let source: Collection<any>;
    let records: Collection<any>;
    let events: { code: string; [field: string]: unknown }[];
    let caller: Mongodash.ReactiveTaskCaller;

    beforeEach(async () => {
        events = [];
        caller = (task) => task();
        instance = getNewInstance();
        ({ mongodash } = instance);
        await instance.initInstance({
            runCronTasks: false,
            onInfo: (event) => events.push(event),
            reactiveTaskCaller: (task) => caller(task),
        });
        mongodash._scheduler.updateInternalOptions({ lockHeartbeatMs: 200, minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10 });
        source = mongodash.getCollection('events');
        records = mongodash.getCollection('events_tasks');
    });
    afterEach(() => instance.cleanUpInstance());

    describe('of the planner', () => {
        const takeCodes = () => {
            const codes = events.map(({ code }) => code).filter((code) => [STARTED, STOPPED, STREAM_ERROR, SCAN_STARTED].includes(code));
            events = [];
            return codes;
        };
        const planner = () => mongodash._scheduler.taskPlannerInstance as any;
        const register = () => mongodash.reactiveTask({ task: 'task', collection: 'events', debounce: 0, handler: async () => undefined });
        const waitForEvent = (awaited: string) => waitUntil(() => events.some(({ code }) => code === awaited), { timeoutMs: 15_000, message: awaited });

        it('come once for a start, an interruption and a stop', async () => {
            await register();
            await mongodash.startReactiveTasks();
            expect(takeCodes()).toEqual([STARTED, SCAN_STARTED]);

            await planner().changeStream.close();
            await waitForEvent(SCAN_STARTED);
            const interruption = events.find(({ code }) => code === STREAM_ERROR);
            expect(interruption).toMatchObject({ error: expect.stringContaining('closed'), message: expect.stringContaining('closed') });
            expect(takeCodes()).toEqual([STREAM_ERROR, STOPPED, STARTED, SCAN_STARTED]);

            await mongodash.stopReactiveTasks();
            expect(takeCodes()).toEqual([STOPPED]);
        });

        it('come once for a lost history', async () => {
            instance.setOnError(() => undefined);
            await register();
            await mongodash.startReactiveTasks();
            await waitUntil(() => planner().streamProgress.hasWorked, { message: 'the stream works' });
            takeCodes();

            await planner().handleStreamError(Object.assign(new Error('history lost'), { code: 286 }));

            expect(takeCodes()).toEqual([STREAM_ERROR, SCAN_STARTED]);
        });

        it.each<[string, () => unknown]>([
            ['is stopped', () => mongodash.stopReactiveTasks()],
            ['is given up', () => planner().abandon()],
        ])('count an interruption also when the planner %s before the stream comes back', async (_end, end) => {
            await register();
            await mongodash.startReactiveTasks();
            takeCodes();

            planner().changeStream.emit('close');
            await end();

            expect(takeCodes().filter((code) => code === STREAM_ERROR)).toHaveLength(1);
        });

        it('come once when the planner is stopped twice', async () => {
            await register();
            await mongodash.startReactiveTasks();
            takeCodes();

            await planner().stop();
            await mongodash.stopReactiveTasks();

            expect(takeCodes()).toEqual([STOPPED]);
        });

        it('do not announce the stop of an instance that has never led', async () => {
            await mongodash.startReactiveTasks();
            await mongodash.stopReactiveTasks();

            expect(takeCodes()).toEqual([]);
        });
    });

    describe('of a failed run', () => {
        type Handler = Mongodash.ReactiveTaskHandler<any>;
        const fail = () => {
            throw new Error('failed');
        };
        const getEvents = (code: string) => events.filter((event) => event.code === code);

        async function run(handler: Handler, maxAttempts = 1) {
            instance.setOnError(() => undefined);
            await mongodash.reactiveTask({
                task: 'task',
                collection: source,
                debounce: 0,
                retryPolicy: { type: 'fixed', interval: '10ms', maxAttempts },
                handler,
            });
            await mongodash.startReactiveTasks();
            await source.insertOne({ _id: 1 });
        }

        async function runUntilFinished(handler: Handler, maxAttempts?: number) {
            await run(handler, maxAttempts);
            const isFinished = { status: { $in: ['completed', 'failed'] } };
            const record = await waitUntil(() => records.findOne(isFinished), { timeoutMs: 15_000, message: 'the task has ended' });
            await mongodash.stopReactiveTasks();
            return record;
        }

        it('tell the task and whether it runs again', async () => {
            const { _id } = await runUntilFinished(async () => fail(), 2);

            expect(getEvents(RUN_FAILED)).toEqual([
                expect.objectContaining({ task: 'task', taskId: _id.toString(), status: 'pending' }),
                expect.objectContaining({ task: 'task', taskId: _id.toString(), status: 'failed' }),
            ]);
        });

        const repeat: typeof caller = (task) => task().catch(task);
        const completeInTransaction: Handler = ({ markCompleted }) => mongodash.withTransaction((session) => markCompleted({ session }));
        const loseLock = () => records.updateOne({}, { $set: { startedAt: new Date(0), status: 'completed', nextRunAt: null } });
        async function changeDocument() {
            await source.updateOne({}, { $set: { isChanged: true } });
            await waitUntil(() => records.findOne({ status: 'processing_dirty' }), { message: 'the change is planned' });
        }
        /** The first run of the handler ends with `handler`, and every later one is successful. */
        const failOnce = (handler: Handler): Handler => {
            let runs = 0;
            return async (context) => {
                runs += 1;
                if (runs === 1) await handler(context);
            };
        };

        it.each<{ when: string; handler: Handler; record: string; statuses: unknown[]; reactiveTaskCaller?: typeof caller }>([
            {
                when: 'the handler throws after markCompleted()',
                handler: async ({ markCompleted }) => {
                    await markCompleted();
                    fail();
                },
                record: 'completed',
                statuses: ['completed'],
            },
            {
                when: 'the handler throws after the transaction with markCompleted()',
                handler: async (context) => {
                    await completeInTransaction(context);
                    fail();
                },
                record: 'completed',
                statuses: ['completed'],
            },
            {
                when: 'the handler throws in the transaction with markCompleted()',
                handler: ({ markCompleted }) =>
                    mongodash.withTransaction(async (session) => {
                        await markCompleted({ session });
                        fail();
                    }),
                record: 'failed',
                statuses: ['failed'],
            },
            {
                when: 'the document changes during the last attempt',
                handler: failOnce(async () => {
                    await changeDocument();
                    fail();
                }),
                record: 'completed',
                statuses: ['pending'],
            },
            {
                when: 'the run has lost its lock before the transaction with markCompleted()',
                handler: async (context) => {
                    await loseLock();
                    await completeInTransaction(context);
                },
                record: 'completed',
                statuses: [undefined],
            },
            {
                when: 'the caller repeats the task',
                handler: failOnce(async () => fail()),
                reactiveTaskCaller: repeat,
                record: 'completed',
                statuses: ['pending'],
            },
            {
                when: 'the caller repeats the task in vain',
                handler: async () => fail(),
                reactiveTaskCaller: repeat,
                record: 'failed',
                statuses: ['pending', 'failed'],
            },
        ])('come once and tell what becomes of the task when $when', async ({ handler, record, statuses, reactiveTaskCaller }) => {
            caller = reactiveTaskCaller ?? caller;

            expect(await runUntilFinished(handler)).toMatchObject({ status: record });

            expect(getEvents(RUN_FAILED).map(({ status }) => status)).toStrictEqual(statuses);
            expect(getEvents(RUN_STARTED)).toHaveLength(getEvents(RUN_FINISHED).length + statuses.length);
        });

        it('come after the event of a lost lock', async () => {
            await runUntilFinished(async (context) => {
                await loseLock();
                await completeInTransaction(context);
            });

            expect(events.map(({ code }) => code).filter((code) => [LOCK_LOST, RUN_FAILED].includes(code))).toEqual([LOCK_LOST, RUN_FAILED]);
        });

        it('come without a status when the outcome cannot be stored', async () => {
            await run(async () => {
                const { MongoServerError } = require('mongodb');
                jest.spyOn(records, 'findOneAndUpdate').mockRejectedValue(new MongoServerError({ message: 'not authorized', code: 13 }));
                fail();
            });

            await waitUntil(() => getEvents(RUN_FAILED).length > 0, { message: 'the failure is reported' });
            expect(getEvents(RUN_FAILED)).toEqual([expect.not.objectContaining({ status: expect.anything() })]);
        });

        it('come also for a handler that fails after its caller has given it up', async () => {
            const gate = createGate();
            caller = (task) => Promise.race([task(), gate.reached.then(() => Promise.reject(new Error('time limit')))]);

            await runUntilFinished(() => gate.pass());
            gate.fail(new Error('too late'));
            await waitUntil(() => getEvents(RUN_FAILED).length === 2, { message: 'both failures are reported' });

            expect(getEvents(RUN_FAILED)).toEqual([
                expect.objectContaining({ reason: 'time limit', status: 'failed' }),
                expect.objectContaining({ reason: 'too late', status: 'failed' }),
            ]);
        });

        it('do not count the time of the caller as the duration of the handler', async () => {
            const callerMs = 1000;
            caller = async (task) => {
                await wait(callerMs);
                return task();
            };

            await runUntilFinished(async (context) => {
                await completeInTransaction(context);
                fail();
            });

            expect(getEvents(RUN_FAILED)[0].duration).toBeLessThan(callerMs);
        });
    });
});
