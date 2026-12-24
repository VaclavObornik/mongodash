import { CommandStartedEvent } from 'mongodb';
import { toMetricValues } from '../../src/reactiveTasks/clusterTotals';
import { REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

jest.setTimeout(20_000);

const METRICS_DOC_ID = 'reactive_tasks_metrics_registry';
const TASK = 'lastPushTask';

describe('metrics saved when reactive tasks stop', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let errors: Error[];
    let handled: number;
    let handlerBody: () => Promise<void>;

    async function init(options: object = {}) {
        await instance.initInstance({
            runCronTasks: false,
            onInfo: () => undefined,
            monitoring: { enabled: true, scrapeMode: 'cluster' },
            clientOptions: { monitorCommands: true },
            ...options,
        } as any);
        await instance.mongodash.reactiveTask({
            collection: 'lastPush',
            task: TASK,
            debounce: 0,
            handler: async () => {
                await handlerBody();
                handled++;
            },
        });
    }

    beforeEach(() => {
        instance = getNewInstance();
        errors = [];
        handled = 0;
        handlerBody = async () => undefined;
        instance.setOnError((error) => errors.push(error));
    });

    afterEach(() => instance.cleanUpInstance());

    const globals = () => instance.mongodash.getCollection<any>('_mongodash_globals');

    const waitForRegularPush = () => waitUntil(() => (instance.mongodash._scheduler as any).metricsCollector.pushInFlight === null);

    async function getSavedCount(): Promise<number> {
        const { totals } = await globals().findOne({ _id: METRICS_DOC_ID });
        const values = toMetricValues(totals, 'reactive_tasks_duration_seconds');
        return values.find(({ metricName }) => metricName === 'reactive_tasks_duration_seconds_count')?.value ?? 0;
    }

    it('contain the tasks handled after the last regular push', async () => {
        await init();
        await instance.mongodash.startReactiveTasks();
        await instance.mongodash.getCollection('lastPush').insertMany([{}, {}, {}, {}, {}]);
        await waitUntil(() => handled === 5);
        await waitForRegularPush();

        await instance.mongodash.stopReactiveTasks();

        await waitUntil(async () => (await getSavedCount()) === 5);
        expect(errors).toEqual([]);
    });

    it('contain a task that finished during the stop', async () => {
        let finishHandler!: () => void;
        handlerBody = () => new Promise<void>((resolve) => (finishHandler = resolve));
        await init();
        await instance.mongodash.startReactiveTasks();
        await instance.mongodash.getCollection('lastPush').insertOne({});
        await waitUntil(() => finishHandler !== undefined);
        await waitForRegularPush();

        const stops = [instance.mongodash.stopReactiveTasks()];
        const restarting = instance.mongodash.startReactiveTasks();
        stops.push(instance.mongodash.stopReactiveTasks());
        await instance.mongodash.getCollection('lastPush').findOne({});
        finishHandler();
        await Promise.all([...stops, restarting]);

        await waitUntil(async () => (await getSavedCount()) === 1);
    });

    it.each([
        ['closed', async (closing: Promise<void>) => closing],
        ['closing', async () => {}],
    ])('cause no error when the client is already %s', async (_state, waitForClose) => {
        await init({ reactiveTaskConcurrency: 0 });
        const lock = { instanceId: 'another instance', expiresAt: new Date(Date.now() + 60000) };
        await globals().updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { lock } }, { upsert: true });
        await instance.mongodash.startReactiveTasks();
        await waitForRegularPush();

        const closing = instance.mongodash.getMongoClient().close();
        await waitForClose(closing);
        await instance.mongodash.stopReactiveTasks();
        // Drivers 4 and 5 cannot close a client twice at the same time.
        await closing;

        expect(errors).toEqual([]);
    });

    it('are added to those of the next run when they are written late', async () => {
        await init();
        const { bulkWrite } = globals();
        await instance.mongodash.startReactiveTasks();
        await waitForRegularPush();
        await instance.mongodash.getCollection('lastPush').insertOne({});
        await waitUntil(() => handled === 1);
        let writeLate: (() => Promise<unknown>) | undefined;
        globals().bulkWrite = (...args: any[]) => {
            globals().bulkWrite = bulkWrite;
            return new Promise((resolve) => (writeLate = async () => resolve(await bulkWrite.apply(globals(), args as any)))) as any;
        };

        await instance.mongodash.stopReactiveTasks();
        await instance.mongodash.startReactiveTasks();
        await waitForRegularPush();
        expect(await getSavedCount()).toBe(0);
        await writeLate!();

        expect(await getSavedCount()).toBe(1);
    });

    it('are written with a time limit', async () => {
        await init();
        const limits: number[] = [];
        instance.mongodash.getMongoClient().on('commandStarted', ({ commandName, command }: CommandStartedEvent) => {
            if (commandName === 'update' && command.updates[0].q._id === METRICS_DOC_ID) limits.push(command.maxTimeMS);
        });

        await instance.mongodash.startReactiveTasks();
        await waitForRegularPush();
        await instance.mongodash.stopReactiveTasks();

        await waitUntil(() => limits.length >= 2);
        expect(new Set(limits)).toEqual(new Set([300000]));
    });
});
