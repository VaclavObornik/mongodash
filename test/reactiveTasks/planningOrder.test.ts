import { AggregateOptions, ClientSession, Collection, Document, Timestamp } from 'mongodb';
import type { PlanningOptions, ReactiveTaskOps } from '../../src/reactiveTasks/ReactiveTaskOps';
import { getNewInstance, waitUntil } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

type Order = { _id: string; status: string; note?: number };

const SCAN: PlanningOptions = { isScan: true };
const EVENTS: PlanningOptions = {};

describe('Plannings of the same document', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let orders: Collection<Order>;
    let tasks: Collection<Document>;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ clientOptions: { monitorCommands: true, readConcernLevel: 'local' } });
        orders = instance.mongodash.getCollection<Order>('orders');
        tasks = instance.mongodash.getCollection('orders_tasks');
        await instance.mongodash.reactiveTask({ task: 'mail', collection: 'orders', watchProjection: { status: 1 }, debounce: 0, handler: async () => {} });
    });

    afterEach(() => instance.cleanUpInstance());

    const getOperationTime = async (): Promise<Timestamp> => (await instance.mongodash.getMongoClient().db().command({ hello: 1 })).operationTime;
    const createPlanner = (): ReactiveTaskOps => {
        const { ReactiveTaskOps: Planner } = require('../../src/reactiveTasks/ReactiveTaskOps');
        return new Planner(instance.mongodash._scheduler.getRegistry(), () => {});
    };
    /** Events have the time of the change, which is the newest write here. */
    const plan = async (planner: ReactiveTaskOps, ids: string[], options = EVENTS) =>
        planner.executePlanningPipeline('orders', ids, options.isScan ? options : { eventTime: await getOperationTime(), ...options });
    const getRecord = (sourceDocId: string) => tasks.findOne({ sourceDocId });
    const getPlannedStatus = async (id: string) => (await getRecord(id))?.lastObservedValues.status;
    const getSource = () => instance.mongodash._scheduler.getRegistry().getEntry('orders')!.sourceCollection;
    const setStatus = (_id: string, status: string) => orders.updateOne({ _id }, { $set: { status } });

    describe('when an older planning waits for a held record', () => {
        let holder: ClientSession;
        let planner: ReactiveTaskOps;

        beforeEach(async () => {
            holder = instance.mongodash.getMongoClient().startSession();
            planner = createPlanner();
            await plan(planner, []);
            await orders.insertMany([
                { _id: '1-free', status: 'new' },
                { _id: '2-held', status: 'new' },
                { _id: '3-changed', status: 'new' },
            ]);
            await plan(planner, ['1-free', '2-held', '3-changed']);
        });

        afterEach(() => holder.endSession());

        /** Resolves when the planning has read all the documents and waits in the server. */
        async function startOlderPlanning(options: PlanningOptions): Promise<{ reply: Promise<unknown> }> {
            holder.startTransaction();
            await tasks.updateOne({ sourceDocId: '2-held' }, { $set: { isHeld: true } }, { session: holder });
            await orders.updateMany({}, { $set: { status: 'paid' } });
            const reply = plan(planner, ['1-free', '2-held', '3-changed'], options);
            await waitUntil(async () => (await getPlannedStatus('1-free')) === 'paid', { intervalMs: 10 });
            return { reply };
        }

        /** The server goes on with the planning. */
        function replaceNextReply(): (error: Error) => void {
            const source = getSource();
            const aggregate = source.aggregate;
            let giveUp!: (error: Error) => void;
            source.aggregate = ((pipeline: Document[], options: AggregateOptions) => {
                source.aggregate = aggregate;
                const reply = source.aggregate(pipeline, options).toArray();
                return { toArray: () => Promise.race([reply, new Promise((_, reject) => (giveUp = reject))]) };
            }) as typeof aggregate;
            return (error) => giveUp(error);
        }

        const isNothingPlanned = async () => {
            const { inprog } = await instance.mongodash
                .getMongoClient()
                .db('admin')
                .command({ currentOp: 1, ns: `${orders.dbName}.orders` });
            return inprog.length === 0;
        };

        async function letOlderPlanningGoOn(): Promise<void> {
            await holder.commitTransaction();
            await waitUntil(async () => (await getPlannedStatus('2-held')) === 'paid');
        }

        it.each([
            ['a scan', 'a new version', SCAN, 'shipped'],
            ['a scan', 'the first version again', SCAN, 'new'],
            ['the previous leader', 'a new version', EVENTS, 'shipped'],
            ['the previous leader', 'the first version again', EVENTS, 'new'],
        ])('%s does not replace %s', async (olderPlanner, _, options, status) => {
            const { reply } = await startOlderPlanning(options);

            await setStatus('3-changed', status);
            await plan(olderPlanner === 'a scan' ? planner : createPlanner(), ['3-changed']);
            await letOlderPlanningGoOn();
            await reply;

            expect(await getPlannedStatus('3-changed')).toBe(status);
        });

        it('one that its client has given up does not replace the first version again', async () => {
            const giveUp = replaceNextReply();
            const { reply } = await startOlderPlanning(EVENTS);
            giveUp(new Error('connection timed out'));
            await expect(reply).rejects.toThrow('connection timed out');

            await setStatus('3-changed', 'new');
            await plan(planner, ['3-changed']);
            await letOlderPlanningGoOn();
            await waitUntil(isNothingPlanned);

            expect(await getPlannedStatus('3-changed')).toBe('new');
        });
    });

    it.each([
        ['replaces the planning that it has seen', {}, 'paid'],
        ['does not replace a newer version, also when 2.x has planned it, without a time', { updatedAt: new Date(0) }, 'new'],
        ['does not replace a planning with another config', { triggerSignature: 'another' }, 'new'],
    ])('one by a worker %s', async (_, change, plannedStatus) => {
        await orders.insertOne({ _id: '1', status: 'new' });
        await plan(createPlanner(), ['1']);
        const seen = (await getRecord('1')) as any;
        await tasks.updateOne({}, { $set: { ...change, seen: true } });
        await setStatus('1', 'paid');

        await createPlanner().planAgain(instance.mongodash._scheduler.getRegistry().getTask('mail')!, '1', seen);

        expect(await getPlannedStatus('1')).toBe(plannedStatus);
    });

    it('one by a worker ends on the server before the worker stops waiting for it', async () => {
        const task = instance.mongodash._scheduler.getRegistry().getTask('mail')!;
        const aggregate = jest.spyOn(task.sourceCollection, 'aggregate');

        await createPlanner().planAgain(task, '1', { updatedAt: new Date() });

        const { maxTimeMS, socketTimeoutMS } = aggregate.mock.calls[0][1] as { maxTimeMS: number; socketTimeoutMS: number };
        expect(maxTimeMS).toBeLessThan(socketTimeoutMS);
    });

    it('have the time of their last change, and in a scan the one of the server after a wait for the writes before it', async () => {
        const { getMongoClient, startReactiveTasks } = instance.mongodash;
        const waitedFor: (Timestamp | undefined)[] = [];
        getMongoClient().on('commandStarted', ({ command }) => {
            if (command.pipeline?.some(({ $merge }: Document) => $merge)) waitedFor.push(command.readConcern?.afterClusterTime);
        });
        await orders.insertOne({ _id: 'scanned', status: 'new' });
        await startReactiveTasks();
        const scanned = await getRecord('scanned');

        let changedAt: Timestamp | undefined;
        await getMongoClient().withSession(async (session) => {
            await session.withTransaction(async () => {
                await orders.insertOne({ _id: 'X', status: 'new' }, { session });
                await orders.insertOne({ _id: 'Y', status: 'new' }, { session });
            });
            changedAt = session.operationTime;
        });
        await waitUntil(async () => (await tasks.countDocuments()) === 3);

        expect([await getRecord('X'), await getRecord('Y')]).toEqual([{}, {}].map(() => expect.objectContaining({ planning: changedAt })));
        const [ofScan, ...ofEvents] = waitedFor;
        expect(ofScan).toEqual(scanned!.planning);
        expect(ofEvents).toEqual(ofEvents.map(() => undefined));
    });

    it('have the time of the newest change when one flush plans several', async () => {
        const { _scheduler, getMongoClient, startReactiveTasks } = instance.mongodash;
        _scheduler.updateInternalOptions({ minBatchIntervalMs: 1000, batchIntervalMs: 10_000 });
        await startReactiveTasks();

        let lastChangeAt: Timestamp | undefined;
        await getMongoClient().withSession(async (session) => {
            await orders.insertOne({ _id: 'X', status: 'new' }, { session });
            await orders.insertOne({ _id: 'Y', status: 'new' }, { session });
            lastChangeAt = session.operationTime;
        });
        await waitUntil(async () => (await tasks.countDocuments()) === 2);

        expect([await getRecord('X'), await getRecord('Y')]).toEqual([{}, {}].map(() => expect.objectContaining({ planning: lastChangeAt })));
    });

    describe('by the time up to which they have seen every write', () => {
        const HOUR_S = 60 * 60;
        const NOW_S = Math.floor(Date.now() / 1000);
        const at = (seconds: number) => new Timestamp({ t: seconds, i: 1 });
        const planAt = (seconds: number, options = EVENTS) => plan(createPlanner(), ['X'], { ...options, eventTime: at(seconds) });

        it.each([
            ['earlier than the record', NOW_S, NOW_S - 1, 'keeps'],
            ['at the same time', NOW_S, NOW_S, 'changes'],
            ['two days late, after the change stream was stopped for so long', NOW_S, NOW_S - 48 * HOUR_S, 'keeps'],
            ['when the record is some hours ahead of the server', NOW_S + 23 * HOUR_S, NOW_S, 'keeps'],
            ['when the record is so far ahead of the server that its time must be wrong', NOW_S + 25 * HOUR_S, NOW_S, 'changes'],
        ])('a planning %s', async (_, recordSeconds, seconds, effect) => {
            await orders.insertOne({ _id: 'X', status: 'new' });
            await planAt(recordSeconds);
            const before = await getRecord('X');
            await setStatus('X', 'paid');

            await planAt(seconds);

            const after = await getRecord('X');
            if (effect === 'keeps') {
                expect(after).toEqual(before);
            } else {
                expect(after).toMatchObject({ lastObservedValues: { status: 'paid' }, planning: at(seconds) });
            }
        });

        it('a planning notes an unchanged record that has the time at which older plannings may still run', async () => {
            await orders.insertOne({ _id: 'X', status: 'new' });
            await planAt(NOW_S);
            const operationTime = require('../../src/reactiveTasks/operationTime');
            jest.spyOn(operationTime, 'getOperationTime').mockResolvedValue(at(NOW_S));

            await planAt(NOW_S + 1);

            expect((await getRecord('X'))!.planning).toEqual(at(NOW_S + 1));
        });

        it('an earlier planning with another config leaves a waiting record alone, and a later scan gives it that config', async () => {
            await orders.insertOne({ _id: 'X', status: 'new' });
            await planAt(NOW_S);
            await tasks.updateMany({}, { $set: { skippedValues: { status: 'new' } } });
            const planned = await getRecord('X');
            instance.mongodash._scheduler.getRegistry().getTask('mail')!.triggerSignature = 'other config';

            await planAt(NOW_S - 1);
            expect(await getRecord('X')).toEqual(planned);

            await planAt(NOW_S + 1, SCAN);
            expect(await getRecord('X')).toEqual({ ...planned, triggerSignature: 'other config', planning: at(NOW_S + 1), skippedValues: undefined });
        });

        it('a record of a version without the field is planned', async () => {
            await orders.insertOne({ _id: 'X', status: 'new' });
            await planAt(NOW_S);
            await tasks.updateMany({}, { $unset: { planning: '' } });
            await setStatus('X', 'paid');

            await planAt(NOW_S);

            expect(await getPlannedStatus('X')).toBe('paid');
        });
    });

    describe('that find nothing new', () => {
        /** Without the watched field. */
        const changeNote = () => orders.updateOne({ _id: 'X' }, { $inc: { note: 1 } });

        it('are noted by a new leader until it plans newer changes, and then cost no write', async () => {
            const { _scheduler, startReactiveTasks } = instance.mongodash;
            const { waitUntilSettled } = await createPlanningProbe(instance.mongodash);
            _scheduler.updateInternalOptions({ lockHeartbeatMs: 100 });
            await startReactiveTasks();
            await waitUntilSettled();
            await orders.insertOne({ _id: 'X', status: 'new' });
            await waitUntilSettled();
            const planned = await getRecord('X');

            (_scheduler as any).leaderElector.forceLoseLeader();
            await changeNote();
            await waitUntilSettled();
            await changeNote();
            await waitUntilSettled();
            const noted = await getRecord('X');
            await changeNote();
            await waitUntilSettled();

            expect(noted!.planning.gt(planned!.planning)).toBe(true);
            expect({ ...noted, planning: null }).toEqual({ ...planned, planning: null });
            expect(await getRecord('X')).toEqual(noted);
        });

        it('leave the finished records alone in a scan', async () => {
            await orders.insertMany([
                { _id: 'X', status: 'new' },
                { _id: 'only the scan plans it', status: 'new' },
            ]);
            await instance.mongodash.startReactiveTasks();
            await waitUntil(async () => (await tasks.countDocuments({ status: 'completed' })) === 2);
            // With drivers 4 and 5, toEqual() never finds ids equal that two instances have read.
            const finished = { ...(await getRecord('X')), _id: null };
            await tasks.deleteMany({ sourceDocId: { $ne: 'X' } });
            await instance.cleanUpInstance();

            instance = getNewInstance();
            await instance.initInstance({}, { keepDatabase: true });
            const watchProjection = { status: 1, missing: 1 };
            await instance.mongodash.reactiveTask<Document>({ task: 'mail', collection: 'orders', watchProjection, handler: async () => {} });
            await instance.mongodash.startReactiveTasks();
            tasks = instance.mongodash.getCollection('orders_tasks');

            expect(await getRecord('only the scan plans it')).not.toBeNull();
            expect({ ...(await getRecord('X')), _id: null }).toEqual(finished);
        });
    });
});
