import { noop } from 'lodash';
import { Collection, Document } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('Reactive tasks - retryPolicy.resetRetriesOnDataChange', () => {
    jest.setTimeout(30_000);

    const MAX_ATTEMPTS = 2;

    let instance: ReturnType<typeof getNewInstance>;
    let source: Collection<Document & { _id: string }>;
    let tasks: Collection;
    /** One entry per run of the handler. */
    let runs: { version: number }[];
    let handlerBody: (document: Document) => Promise<void>;

    async function start(resetRetriesOnDataChange?: boolean) {
        runs = [];
        instance = getNewInstance();
        instance.setOnError(noop);
        const { mongodash } = instance;
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        source = mongodash.getCollection('retried') as any;
        tasks = mongodash.getCollection('retried_tasks');
        await mongodash.reactiveTask({
            task: 'retried',
            collection: 'retried',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: MAX_ATTEMPTS, resetRetriesOnDataChange },
            handler: async () => {
                const document = await source.findOne({ _id: 'doc' });
                runs.push({ version: document!.version });
                await handlerBody(document!);
            },
        });
        await mongodash.startReactiveTasks();
    }

    afterEach(() => instance.cleanUpInstance());

    const fail = async () => {
        throw new Error('handler failed');
    };
    const succeed = async () => {};

    const writeVersion = (version: number) => source.updateOne({ _id: 'doc' }, { $set: { version } }, { upsert: true });
    const waitForRecord = (filter: Document) => waitUntil(() => tasks.findOne(filter), { intervalMs: 10, message: JSON.stringify(filter) });
    const waitForVersion = (version: number, status: string) => waitForRecord({ status, 'lastObservedValues.version': version });
    const runsOfVersion = (version: number) => runs.filter((run) => run.version === version).length;

    it.each([undefined, true])('starts counting again after a change by default (%p)', async (option) => {
        handlerBody = fail;
        await start(option);

        await writeVersion(1);
        await waitForVersion(1, 'failed');
        await writeVersion(2);
        const record = await waitForVersion(2, 'failed');

        expect(runsOfVersion(1)).toBe(MAX_ATTEMPTS);
        expect(runsOfVersion(2)).toBe(MAX_ATTEMPTS);
        expect(record.attempts).toBe(MAX_ATTEMPTS);
    });

    it('keeps counting after a change when set to false, so a used up limit allows one run per change', async () => {
        handlerBody = fail;
        await start(false);

        await writeVersion(1);
        const { firstErrorAt } = await waitForVersion(1, 'failed');
        await writeVersion(2);
        const record = await waitForVersion(2, 'failed');

        expect(runsOfVersion(1)).toBe(MAX_ATTEMPTS);
        expect(runsOfVersion(2)).toBe(1);
        expect(record).toMatchObject({ attempts: MAX_ATTEMPTS + 1, firstErrorAt });
    });

    it('starts counting again after a success when set to false', async () => {
        handlerBody = succeed;
        await start(false);
        for (let version = 1; version <= MAX_ATTEMPTS + 1; version++) {
            await writeVersion(version);
            await waitForVersion(version, 'completed');
        }

        handlerBody = fail;
        await writeVersion(10);
        await waitForVersion(10, 'failed');

        expect(runsOfVersion(10)).toBe(MAX_ATTEMPTS);
    });

    describe('when the document changes during a run and the option is false', () => {
        async function changeDocument(version: number) {
            await writeVersion(version);
            await waitForRecord({ status: 'processing_dirty', 'lastObservedValues.version': version });
        }

        it('counts a run that failed', async () => {
            handlerBody = async ({ version }) => {
                if (version === 1) await changeDocument(2);
                await fail();
            };
            await start(false);

            await writeVersion(1);
            const record = await waitForVersion(2, 'failed');

            expect(runs).toEqual([{ version: 1 }, { version: 2 }]);
            expect(record).toMatchObject({ attempts: MAX_ATTEMPTS, lastError: 'handler failed' });
            expect(record.firstErrorAt.getTime()).toBeLessThanOrEqual(record.executionHistory[0].at.getTime());
        });

        it('starts counting again after a run that succeeded', async () => {
            const lastVersion = MAX_ATTEMPTS + 2;
            handlerBody = async ({ version }) => {
                if (version === lastVersion) await fail();
                await changeDocument(version + 1);
            };
            await start(false);

            await writeVersion(1);
            const record = await waitForVersion(lastVersion, 'failed');

            expect(runsOfVersion(lastVersion)).toBe(MAX_ATTEMPTS);
            expect(record.attempts).toBe(MAX_ATTEMPTS);
        });

        it('forgets an earlier error after a run that succeeded', async () => {
            let succeeded = false;
            handlerBody = async ({ version }) => {
                if (version === 1 && runs.length === 1) await fail();
                if (version === 1) {
                    const { lastError } = await waitForRecord({ status: 'processing' });
                    expect(lastError).toBe('handler failed');
                    await changeDocument(2);
                    return;
                }
                const record = await waitForRecord({ status: 'processing' });
                succeeded = record.lastError === null && record.firstErrorAt === null;
            };
            await start(false);

            await writeVersion(1);
            await waitForVersion(2, 'completed');

            expect(succeeded).toBe(true);
        });
    });
});
