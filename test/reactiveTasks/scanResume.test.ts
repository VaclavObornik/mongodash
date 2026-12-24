import { Collection, ObjectId } from 'mongodb';
import { createSandbox, SinonSpy } from 'sinon';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';
import { insertInvalidText } from '../testHelpersReactive';

jest.setTimeout(60_000);

const SOURCE = 'scanResume';
const TASK = 'scanResumeTask';

describe('Reactive Tasks - a scan that is interrupted after every batch', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let scheduler: any;
    let source: Collection<any>;
    let globals: Collection<any>;
    let plan: SinonSpy;
    let checkpoints: unknown[];
    let errors: Error[];
    let interrupt: () => void;

    beforeEach(async () => {
        instance = getNewInstance();
        checkpoints = [];
        errors = [];
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        scheduler = instance.mongodash._scheduler;
        scheduler.updateInternalOptions({ batchSize: 1, lockHeartbeatMs: 50, minPollMs: 10, maxPollMs: 50, jitterMs: 1 });
        source = instance.mongodash.getCollection(SOURCE);
        globals = instance.mongodash.getCollection('_mongodash_globals');
        await instance.mongodash.reactiveTask({ collection: SOURCE, task: TASK, debounce: '1h', handler: async () => undefined });
        plan = sandbox.spy(require('../../src/reactiveTasks/ReactiveTaskOps').ReactiveTaskOps.prototype, 'executePlanningPipeline');
        const updateOne = globals.updateOne.bind(globals);
        sandbox.stub(globals, 'updateOne').callsFake((async (...args: any[]) => {
            const result = await (updateOne as any)(...args);
            const checkpoint = args[1].$set?.[`reconciliationState.${TASK}.lastId`];
            if (checkpoint !== undefined) {
                checkpoints.push(checkpoint);
                const run = scheduler.taskPlannerInstance.currentRun;
                interrupt();
                await waitUntil(() => run.stopped, { intervalMs: 5, timeoutMs: 15000, message: 'the scan was interrupted' });
            }
            return result;
        }) as any);
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
        sandbox.restore();
    });

    const isScanned = async () => (await globals.findOne({ _id: PLANNER_STATE_DOC_ID }))?.reconciliation?.[TASK] === true;

    /** Calls from the change stream name no tasks. */
    const getScannedIds = () => plan.args.filter(([, , tasks]) => tasks).flatMap(([, ids]) => ids);

    /** Stops the instance after every batch of the scan. */
    async function restartUntilScanned(maxRuns: number) {
        let stopping = Promise.resolve();
        interrupt = () => {
            stopping = instance.mongodash.stopReactiveTasks();
        };
        for (let runs = 0; runs < maxRuns && !(await isScanned()); runs++) {
            await instance.mongodash.startReactiveTasks();
            await stopping;
        }
        expect(await isScanned()).toBe(true);
    }

    async function expectEveryIdOnceInOrder() {
        const ids = (await source.find().sort({ _id: 1 }).toArray()).map(({ _id }) => _id);
        expect(getScannedIds()).toEqual(ids);
        expect(checkpoints).toEqual(ids);
        expect(await instance.mongodash.getCollection(`${SOURCE}_tasks`).countDocuments()).toBe(ids.length);
    }

    const numbersAndStrings = ['b', 1, '', -1, '$a', 0, 2.5];
    const sixTypes = [...numbersAndStrings, { a: 2 }, {}, { a: 'x' }, new ObjectId(), new ObjectId(), false, true, new Date(0), new Date()];

    describe.each<[string, unknown[]]>([
        ['two types', numbersAndStrings],
        ['six types', sixTypes],
    ])('with ids of %s', (_name, ids) => {
        beforeEach(() => source.insertMany(ids.map((_id) => ({ _id }))));

        it('plans every document once, when the instance is stopped and started again', async () => {
            await restartUntilScanned(ids.length + 1);

            await expectEveryIdOnceInOrder();
            expect(errors).toEqual([]);
        });

        it('plans every document once, while the change stream can never open', async () => {
            const { StopLimit } = require('../../src/reactiveTasks/waitForInFlight');
            sandbox.stub(StopLimit.prototype, 'remainingMs').get(() => 20);
            const dbPrototype = Object.getPrototypeOf(instance.mongodash.getMongoClient().db());
            const { watch } = dbPrototype;
            sandbox.stub(dbPrototype, 'watch').callsFake(function (this: unknown, ...args: unknown[]) {
                const stream = watch.apply(this, args);
                stream.next = () => new Promise((_, reject) => (interrupt = () => reject(Object.assign(new Error('not authorized'), { code: 13 }))));
                return stream;
            });

            await instance.mongodash.startReactiveTasks();
            await waitUntil(isScanned, { timeoutMs: 45000, message: 'the scan has ended' });

            await expectEveryIdOnceInOrder();
        });
    });

    it('plans the documents behind an _id that is not valid UTF-8', async () => {
        await source.insertMany([{ _id: 'b' }, { _id: 'b日' }]);
        await insertInvalidText(source, { _id: 'b#' });

        await restartUntilScanned(4);

        const plannedIds = await instance.mongodash.getCollection(`${SOURCE}_tasks`).distinct('sourceDocId');
        expect(plannedIds).toEqual(['b', 'b日']);
        expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining(`documents of the collection '${SOURCE}': 'b\uFFFD'.`)]);
    });
});
