import { Collection } from 'mongodb';
import { createSandbox } from 'sinon';
import { toMetaKey } from '../../src/reactiveTasks/metaDocumentKeys';
import { PLANNER_STATE_DOC_ID, REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { toStoredConfig } from '../../src/reactiveTasks/triggerSignature';
import { getNewInstance } from '../testHelpers';

jest.setTimeout(30_000);

const SOURCES = ['plannerStopA', 'plannerStopB'];
const FAST = { lockHeartbeatMs: 60_000, minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 };

/** Holds one call of a method after its work is done, as when the stop arrives while the server answers. */
function holdAfter(target: any, method: string, matches: (...args: any[]) => boolean = () => true) {
    let markReached!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (markReached = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const original = target[method];
    let held = false;
    return {
        reached,
        release,
        fake: async function (this: unknown, ...args: any[]) {
            const result = await original.apply(this, args);
            if (!held && matches(...args)) {
                held = true;
                markReached();
                await released;
            }
            return result;
        },
    };
}

describe('Reactive Tasks - a stop during the start of the planner', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let scheduler: any;
    let globals: Collection<any>;
    let errors: Error[];
    let commands: string[];
    let recording: boolean;

    beforeEach(async () => {
        instance = getNewInstance();
        errors = [];
        commands = [];
        recording = false;
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined, clientOptions: { monitorCommands: true }, monitoring: { enabled: false } });
        scheduler = instance.mongodash._scheduler;
        scheduler.updateInternalOptions(FAST);
        globals = instance.mongodash.getCollection('_mongodash_globals');
        for (const collection of SOURCES) {
            await instance.mongodash.reactiveTask({
                collection,
                task: `${collection}.task`,
                handler: async () => undefined,
                evolution: { handlerVersion: 2, onHandlerVersionChange: 'reprocess_all' },
            });
            await instance.mongodash.getCollection<any>(collection).insertOne({ _id: 'existing' });
        }
        const previousConfig = toStoredConfig({ filter: { active: true } });
        const previousTasks = SOURCES.map((collection) => [toMetaKey(`${collection}.task`), { triggerConfig: previousConfig, handlerVersion: 1 }]);
        await globals.insertOne({ _id: PLANNER_STATE_DOC_ID, tasks: Object.fromEntries(previousTasks) });
        instance.mongodash.getMongoClient().on('commandStarted', ({ commandName, command }) => {
            if (recording) commands.push(`${commandName} ${JSON.stringify(command).slice(0, 200)}`);
        });
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
        sandbox.restore();
    });

    /** The planner itself waits for nothing any more after a stop. */
    async function waitForAbandonedWork(): Promise<void> {
        const planner = scheduler.taskPlannerInstance;
        while (planner?.backgroundWork) await planner.backgroundWork;
    }
    const isMetaUpdate = (part: string) => (_filter: unknown, update: unknown) => JSON.stringify(update).includes(part);
    const repositories = () =>
        scheduler
            .getRegistry()
            .getAllEntries()
            .map(({ repository }: any) => repository);

    const steps: Record<string, () => { target: any; method: string; matches?: (...args: any[]) => boolean }> = {
        'the legacy migration of a collection': () => ({ target: repositories()[0], method: 'migrateLegacyScheduledFields' }),
        'the mark of a migrated collection': () => ({ target: globals, method: 'updateOne', matches: isMetaUpdate('legacyMigratedCollections') }),
        'the question whether a new filter needs a scan': () => ({
            target: require('../../src/reactiveTasks/ReactiveTaskPlanner').ReactiveTaskPlanner.prototype,
            method: 'selectsUnplannedDocuments',
        }),
        'the reset for a new handler version': () => ({ target: repositories()[0], method: 'resetTasksForUpgrade' }),
        'the last reset for a new handler version': () => ({ target: repositories()[1], method: 'resetTasksForUpgrade' }),
        'the reset of the reconciliation marks': () => ({ target: globals, method: 'updateOne', matches: isMetaUpdate('"reconciliation.') }),
        'the store of the task config': () => ({ target: globals, method: 'updateOne', matches: isMetaUpdate('triggerConfig') }),
        'the planning of a scanned batch': () => ({
            target: require('../../src/reactiveTasks/ReactiveTaskOps').ReactiveTaskOps.prototype,
            method: 'executePlanningPipeline',
        }),
        'the save of the stream position': () => ({ target: globals, method: 'updateOne', matches: isMetaUpdate('streamState.resumeToken') }),
        'the plan of the first cleanup': () => ({ target: globals, method: 'updateOne', matches: isMetaUpdate('cleanupPlannedAt') }),
    };

    async function expectNothingAfter({ target, method, matches }: ReturnType<(typeof steps)[string]>): Promise<void> {
        const step = holdAfter(target, method, matches);
        sandbox.stub(target, method).callsFake(step.fake as any);

        const starting = instance.mongodash.startReactiveTasks();
        await step.reached;
        await instance.mongodash.stopReactiveTasks();
        recording = true;
        step.release();
        await starting;
        await waitForAbandonedWork();

        expect(commands).toEqual([]);
        expect(errors).toEqual([]);
    }

    it.each(Object.keys(steps))('does nothing more in the database after %s', (name) => expectNothingAfter(steps[name]()));

    it.each([1, 2, 3, 4, 5, 6, 7])('does nothing more in the database after the read number %i of the state', async (number) => {
        let reads = 0;
        const target = require('../../src/reactiveTasks/readMetaDocument');

        await expectNothingAfter({ target, method: 'readMetaDocument', matches: () => ++reads === number });
    });

    it.each([PLANNER_STATE_DOC_ID, REACTIVE_TASK_META_DOC_ID])(
        'does nothing more in the database after the first read of %s at an upgrade from 2.x',
        async (id) => {
            await globals.deleteMany({});
            await globals.insertOne({ _id: REACTIVE_TASK_META_DOC_ID, tasks: { [`${SOURCES[0]}.task`]: { handlerVersion: 1 } } });
            const readMetaDocument = require('../../src/reactiveTasks/readMetaDocument');

            await expectNothingAfter({ target: readMetaDocument, method: 'readMetaDocument', matches: (_globals, readId) => readId === id });

            expect(await globals.countDocuments({ _id: PLANNER_STATE_DOC_ID })).toBe(0);
        },
    );

    it('does not count an interrupted cleanup as done', async () => {
        scheduler.updateInternalOptions({ ...FAST, getNextCleanupDate: () => new Date(0) });
        const [, repository] = repositories();
        const step = holdAfter(repository, 'cleanUpNextRecords');
        sandbox.stub(repository, 'cleanUpNextRecords').callsFake(step.fake as any);

        const starting = instance.mongodash.startReactiveTasks();
        await step.reached;
        await instance.mongodash.stopReactiveTasks();
        step.release();
        await starting;
        await waitForAbandonedWork();

        expect((await globals.findOne({ lastReconciledAt: { $exists: true } })).lastCleanupAt).toBeUndefined();
        expect(errors).toEqual([]);
    });

    describe('when the application closes the client after the stop', () => {
        const interrupted = Object.assign(new Error('Operation interrupted because client was closed'), { name: 'MongoClientClosedError' });

        it.each<[string, () => { target: any; method: string }]>([
            ['the legacy migration', () => ({ target: repositories()[0], method: 'migrateLegacyScheduledFields' })],
            ['the reset for a new handler version', () => ({ target: repositories()[0], method: 'resetTasksForUpgrade' })],
            ['the check of the replica set', () => ({ target: Object.getPrototypeOf(instance.mongodash.getMongoClient().db()), method: 'command' })],
        ])('stays quiet when that interrupts %s', async (_name, getStep) => {
            const { target, method } = getStep();
            const step = holdAfter(target, method);
            sandbox.stub(target, method).callsFake(async function (this: unknown, ...args: any[]) {
                await step.fake.apply(this, args);
                throw interrupted;
            });

            const starting = instance.mongodash.startReactiveTasks();
            await step.reached;
            await instance.mongodash.stopReactiveTasks();
            await instance.mongodash.getMongoClient().close();
            step.release();

            await expect(starting).resolves.toBeUndefined();
            await waitForAbandonedWork();
            expect(errors).toEqual([]);
        });
    });

    describe('while the first index of a new task is created', () => {
        const NEW_SOURCE = 'plannerStopNew';

        async function holdIndexCreation() {
            const tasks = instance.mongodash.getCollection(`${NEW_SOURCE}_tasks`);
            const step = holdAfter(tasks, 'createIndex');
            const createIndex = sandbox.stub(tasks, 'createIndex').callsFake(step.fake as any);
            const registering = instance.mongodash.reactiveTask({ collection: NEW_SOURCE, task: 'newTask', handler: async () => undefined });
            await step.reached;

            const { repository } = scheduler.getRegistry().getEntry(NEW_SOURCE);
            const { get } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(repository), 'initPromise')!;
            const startWaits = new Promise<void>((resolve) => {
                Object.defineProperty(repository, 'initPromise', {
                    get() {
                        resolve();
                        return get!.call(this);
                    },
                });
            });
            const starting = instance.mongodash.startReactiveTasks();
            await startWaits;
            return { tasks, step, createIndex, registering, starting };
        }

        it('creates no other index, and rejects nothing when the client is closed', async () => {
            const { step, createIndex, registering, starting } = await holdIndexCreation();

            await instance.mongodash.stopReactiveTasks();
            await instance.mongodash.getMongoClient().close();
            step.release();

            await expect(starting).resolves.toBeUndefined();
            await expect(registering).resolves.toBeUndefined();
            expect(createIndex.callCount).toBe(1);
            expect(errors).toEqual([]);
        });

        it('creates all indexes in the next start, also when it comes before the end of the old creation', async () => {
            const { tasks, step, createIndex, registering, starting } = await holdIndexCreation();
            await instance.mongodash.stopReactiveTasks();

            await instance.mongodash.startReactiveTasks();

            const names = (await tasks.indexes()).map(({ name }) => name);
            expect(names).toEqual(expect.arrayContaining(['polling_idx', 'sourceDocId_1_task_1']));
            step.release();
            await Promise.all([starting, registering]);
            expect(createIndex.callCount).toBe(3);
            expect(errors).toEqual([]);
        });
    });
});
