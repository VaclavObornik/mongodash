import { Collection } from 'mongodb';
import { createSandbox, SinonFakeTimers, SinonSpy, useFakeTimers } from 'sinon';
import { RepeatedFailures } from '../../src/reactiveTasks/RepeatedFailures';
import { getNewInstance, waitUntil } from '../testHelpers';
import { FaultyProxy } from '../testHelpersProxy';

jest.setTimeout(30_000);

const SOURCE = 'scanFailures';
const DOCUMENTS = 2500;

describe('Reactive Tasks - a reconciliation that fails in the middle', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let scheduler: any;
    let proxy: FaultyProxy;
    let tasks: Collection<any>;
    let errors: Error[];
    let messages: string[];
    let watch: SinonSpy;
    let plan: SinonSpy;

    beforeEach(async () => {
        proxy = new FaultyProxy();
        instance = getNewInstance();
        errors = [];
        messages = [];
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ uri: await proxy.start(), runCronTasks: false, onInfo: ({ message }: any) => messages.push(message) });
        scheduler = instance.mongodash._scheduler;
        scheduler.updateInternalOptions({ lockHeartbeatMs: 200, minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        tasks = instance.mongodash.getCollection(`${SOURCE}_tasks`);
        await instance.mongodash.reactiveTask({ collection: SOURCE, task: 'scanFailuresTask', debounce: '1h', handler: async () => undefined });
        await instance.mongodash.getCollection<any>(SOURCE).insertMany(Array.from({ length: DOCUMENTS }, (_, i) => ({ _id: i })));
        watch = sandbox.spy(Object.getPrototypeOf(instance.mongodash.getMongoClient().db()), 'watch');
        plan = sandbox.spy(require('../../src/reactiveTasks/ReactiveTaskOps').ReactiveTaskOps.prototype, 'executePlanningPipeline');
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
        sandbox.restore();
        proxy.stop();
    });

    const count = (message: string) => messages.filter((value) => value === message).length;
    const readsSource = (data: Buffer) => data.includes('getMore') && data.includes(`\0${SOURCE}\0`);

    it('goes on from the checkpoint at the next heartbeat, with the same change stream', async () => {
        const cut = proxy.cutNext(readsSource);
        await instance.mongodash.startReactiveTasks();
        await cut;
        await waitUntil(() => count('Reconciliation complete.') === 1, { timeoutMs: 15000, message: 'the reconciliation was completed' });

        expect(await tasks.countDocuments()).toBe(DOCUMENTS);
        const plannedIds = plan.getCalls().flatMap(({ args }) => args[1] as number[]);
        expect(plannedIds).toHaveLength(DOCUMENTS);
        expect(errors).toHaveLength(1);
        expect(watch.callCount).toBe(1);
    });

    it('reports a scan that keeps failing once, and says that it is complete only when it is', async () => {
        const source = instance.mongodash.getCollection(SOURCE);
        const { aggregate } = source;
        const failing = sandbox.stub(source, 'aggregate').callsFake(() => {
            throw new Error('scan failed');
        });
        await instance.mongodash.startReactiveTasks();
        await waitUntil(() => failing.callCount >= 4, { timeoutMs: 15000, message: 'the scan was tried again' });

        expect(errors.map(({ message }) => message)).toEqual(['scan failed']);
        expect(count('Reconciliation complete.')).toBe(0);

        failing.callsFake(aggregate);
        await waitUntil(() => count('Reconciliation complete.') === 1, { timeoutMs: 15000, message: 'the reconciliation was completed' });
        expect(await tasks.countDocuments()).toBe(DOCUMENTS);
        expect(watch.callCount).toBe(1);
    });
});

describe('RepeatedFailures', () => {
    let clock: SinonFakeTimers;

    beforeEach(() => {
        clock = useFakeTimers();
        jest.spyOn(process, 'uptime').mockImplementation(() => Date.now() / 1000);
    });

    afterEach(() => {
        clock.restore();
        jest.restoreAllMocks();
    });

    it('lets each cause through once, and again every hour', () => {
        const failures = new RepeatedFailures();
        const report = (message: string, code?: number) => failures.shouldReport(Object.assign(new Error(message), { code }));

        expect(report('connection 5 closed')).toBe(true);
        expect(report('connection 6 closed')).toBe(false);
        expect(report('refused', 13)).toBe(true);
        expect(report('refused for another reason', 13)).toBe(false);

        clock.tick(60 * 60 * 1000 - 1);
        expect(report('connection 7 closed')).toBe(false);
        clock.tick(1);
        expect(report('connection 8 closed')).toBe(true);
        expect(report('connection 9 closed')).toBe(false);

        failures.reset();
        expect(report('connection 10 closed')).toBe(true);
    });

    it('sends no reminder for a failure that has ended, even when nobody reset it', () => {
        const HOUR = 60 * 60 * 1000;
        const failures = new RepeatedFailures(1);
        const fail = () => failures.shouldReport(new Error('read failed'));

        expect([fail(), fail()]).toEqual([false, true]);
        clock.tick(HOUR / 2);
        expect(fail()).toBe(false);
        clock.tick(HOUR);
        expect([fail(), fail()]).toEqual([false, true]);
    });
});
