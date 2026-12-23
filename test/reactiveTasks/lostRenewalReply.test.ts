import { Collection } from 'mongodb';
import { createSandbox } from 'sinon';
import { CODE_REACTIVE_TASK_LOCK_LOST } from '../../src';
import { createContinuousLock } from '../../src/createContinuousLock';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';

jest.setTimeout(20_000);

const isRenewal = (update: unknown) => Array.isArray(update) && 'nextRunAtByServer' in (update[0].$set ?? {});

describe('Reactive tasks - a lock renewal that fails', () => {
    const sandbox = createSandbox();
    let instance: Instance;
    let errors: string[];
    let infoCodes: string[];
    let records: Collection<any>;

    beforeEach(async () => {
        errors = [];
        infoCodes = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, visibilityTimeoutMs: 5000, onInfo: (info: any) => infoCodes.push(info.code) });
        records = instance.mongodash.getCollection('source_tasks');
    });

    afterEach(async () => {
        sandbox.restore();
        await instance.cleanUpInstance();
    });

    /** The first renewals fail: the server either did them and the reply got lost, or never got them. */
    function failRenewals(count: number, isDone: boolean) {
        const outcomes: ('failed' | 'renewed' | 'refused')[] = [];
        const updateOne = records.updateOne.bind(records);
        sandbox.stub(records, 'updateOne').callsFake(async (...args: Parameters<typeof updateOne>) => {
            if (!isRenewal(args[1])) return updateOne(...args);
            if (outcomes.length < count) {
                if (isDone) await updateOne(...args);
                outcomes.push('failed');
                throw new Error('connection closed');
            }
            const result = await updateOne(...args);
            outcomes.push(result.matchedCount ? 'renewed' : 'refused');
            return result;
        });
        return outcomes;
    }

    describe.each([
        ['whose reply got lost', true],
        ['that never reached the server', false],
    ])('%s', (_name, isDone) => {
        it.each([1, 3])('is not a lost lock (%i in a row)', async (count) => {
            const original = globalThis.setTimeout;
            const fasterRenewals = (callback: () => void, ms?: number) => original(callback, ms === 1000 ? 10 : ms);
            sandbox.stub(globalThis, 'setTimeout').callsFake(fasterRenewals as typeof setTimeout);
            const outcomes = failRenewals(count, isDone);
            let runs = 0;
            await instance.mongodash.reactiveTask({
                collection: 'source',
                task: 'task',
                debounce: 0,
                handler: async () => {
                    runs++;
                    await waitUntil(() => outcomes.length > count, { intervalMs: 5, message: 'a renewal after the failed ones' });
                },
            });
            await instance.mongodash.startReactiveTasks();
            await instance.mongodash.getCollection<any>('source').insertOne({ _id: 'doc' });

            const record = await waitUntil(() => records.findOne({ status: 'completed' }), { intervalMs: 10, message: 'the task is completed' });

            expect(outcomes[count]).toBe('renewed');
            expect(record).toMatchObject({ attempts: 1 });
            expect(runs).toBe(1);
            expect(infoCodes).not.toContain(CODE_REACTIVE_TASK_LOCK_LOST);
            expect(errors).toEqual(Array(count).fill('connection closed'));
        });
    });

    it('does not hide that somebody else took the lock meanwhile', async () => {
        const nextRunAt = new Date(Date.now() + 60_000);
        await records.insertOne({ _id: 'record', nextRunAt });
        const outcomes = failRenewals(1, true);

        let stop!: () => Promise<void>;
        const takenAt = new Date(Date.now() + 120_000);
        const lockLost = new Promise<void>((resolve) => {
            stop = createContinuousLock(records, 'record', 'nextRunAt', 100, { expectedInitialValue: nextRunAt, onLockLost: resolve });
        });
        await waitUntil(() => outcomes.length > 0, { intervalMs: 5 });
        await records.updateOne({ _id: 'record' }, { $set: { nextRunAt: takenAt } });
        await lockLost;
        await stop();

        expect(outcomes[outcomes.length - 1]).toBe('refused');
        expect((await records.findOne({ _id: 'record' })).nextRunAt).toEqual(takenAt);
    });

    it('does not take a value from before the last renewal for its own', async () => {
        const nextRunAt = new Date(Date.now() + 60_000);
        await records.insertOne({ _id: 'record', nextRunAt });
        const outcomes = failRenewals(0, true);

        let stop!: () => Promise<void>;
        const lockLost = new Promise<void>((resolve) => {
            stop = createContinuousLock(records, 'record', 'nextRunAt', 100, { expectedInitialValue: nextRunAt, onLockLost: resolve });
        });
        await waitUntil(() => outcomes.length > 0, { intervalMs: 5 });
        await records.updateOne({ _id: 'record' }, { $set: { nextRunAt } });
        await lockLost;
        await stop();

        expect(outcomes[outcomes.length - 1]).toBe('refused');
    });
});
