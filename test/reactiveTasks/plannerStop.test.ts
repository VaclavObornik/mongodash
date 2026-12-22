import { Collection } from 'mongodb';
import { createSandbox } from 'sinon';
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
        instance.mongodash.getMongoClient().on('commandStarted', ({ commandName, command }) => {
            if (recording) commands.push(`${commandName} ${JSON.stringify(command).slice(0, 200)}`);
        });
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
        sandbox.restore();
    });

    const isMetaUpdate = (part: string) => (_filter: unknown, update: unknown) => JSON.stringify(update).includes(part);
    const repositories = () =>
        scheduler
            .getRegistry()
            .getAllEntries()
            .map(({ repository }: any) => repository);

    const steps: Record<string, () => { target: any; method: string; matches?: (...args: any[]) => boolean }> = {
        'the legacy migration of a collection': () => ({ target: repositories()[0], method: 'migrateLegacyScheduledFields' }),
        'the mark of a migrated collection': () => ({ target: globals, method: 'updateOne', matches: isMetaUpdate('legacyMigratedCollections') }),
        'the reset for a new handler version': () => ({ target: repositories()[0], method: 'resetTasksForUpgrade' }),
        'the reset of the reconciliation marks': () => ({ target: globals, method: 'updateOne', matches: isMetaUpdate('"reconciliation.') }),
        'the store of the task config': () => ({ target: globals, method: 'updateOne', matches: isMetaUpdate('triggerConfig') }),
        'the planning of a scanned batch': () => ({
            target: require('../../src/reactiveTasks/ReactiveTaskOps').ReactiveTaskOps.prototype,
            method: 'executePlanningPipeline',
        }),
        'the cleanup of orphaned records': () => ({ target: repositories()[0], method: 'deleteOrphanedTasks' }),
    };

    it.each(Object.keys(steps))('does nothing more in the database after %s', async (name) => {
        const { target, method, matches } = steps[name]();
        const step = holdAfter(target, method, matches);
        sandbox.stub(target, method).callsFake(step.fake as any);

        const starting = instance.mongodash.startReactiveTasks();
        await step.reached;
        await instance.mongodash.stopReactiveTasks();
        recording = true;
        step.release();
        await starting;
        await scheduler.taskPlannerInstance.waitForBackgroundWork();

        expect(commands).toEqual([]);
        expect(errors).toEqual([]);
    });

    it('does not count an interrupted cleanup as done', async () => {
        scheduler.updateInternalOptions({ ...FAST, getNextCleanupDate: () => new Date(0) });
        const [, repository] = repositories();
        let calls = 0;
        // The first call belongs to the reconciliation.
        const step = holdAfter(repository, 'deleteOrphanedTasks', () => ++calls === 2);
        sandbox.stub(repository, 'deleteOrphanedTasks').callsFake(step.fake as any);

        const starting = instance.mongodash.startReactiveTasks();
        await step.reached;
        await instance.mongodash.stopReactiveTasks();
        step.release();
        await starting;
        await scheduler.taskPlannerInstance.waitForBackgroundWork();

        expect((await globals.findOne({ lastReconciledAt: { $exists: true } })).lastCleanupAt).toBeUndefined();
        expect(errors).toEqual([]);
    });

    it('stays quiet when the client is closed during the legacy migration', async () => {
        const [repository] = repositories();
        const step = holdAfter(repository, 'migrateLegacyScheduledFields');
        sandbox.stub(repository, 'migrateLegacyScheduledFields').callsFake(step.fake as any);

        const starting = instance.mongodash.startReactiveTasks();
        await step.reached;
        await instance.mongodash.stopReactiveTasks();
        await instance.mongodash.getMongoClient().close();
        step.release();
        await starting;

        expect(errors).toEqual([]);
    });
});
