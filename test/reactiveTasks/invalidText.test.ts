import { Collection, Document } from 'mongodb';
import { ReactiveTask } from '../../src';
import { getNewInstance, waitUntil } from '../testHelpers';
import { insertInvalidText } from '../testHelpersReactive';

jest.setTimeout(60_000);

describe('Reactive tasks - text that the driver refuses to read', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let source: Collection<any>;
    let errors: string[];
    let handled: unknown[];

    beforeEach(async () => {
        errors = [];
        handled = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        instance.mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10 });
        source = instance.mongodash.getCollection('texts');
    });
    afterEach(() => instance.cleanUpInstance());

    const register = (options: Partial<ReactiveTask<any>> = {}) =>
        instance.mongodash.reactiveTask<any>({
            task: 'task',
            collection: 'texts',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '10ms', maxAttempts: 2 },
            handler: async ({ docId, getDocument }) => {
                await getDocument();
                handled.push(docId);
            },
            ...options,
        });
    const waitForRuns = (...ids: string[]) => waitUntil(() => ids.every((id) => handled.includes(id)), { timeoutMs: 10_000, message: `${ids} were handled` });

    /** The report can come after the runs of the other documents. */
    async function expectErrors(...expected: unknown[]) {
        await waitUntil(() => errors.length >= expected.length, { timeoutMs: 10_000, message: `${expected.length} errors were reported` });
        expect(errors).toEqual(expected);
    }

    /** Before the start, a scan finds the documents, and after it the change stream. */
    async function startAndInsert(way: string, insert: () => Promise<unknown>) {
        if (way === 'scan') await insert();
        await instance.mongodash.startReactiveTasks();
        if (way === 'change stream') await insert();
    }
    const unreadable = (id: string) => expect.stringContaining(`No reactive task can handle these documents of the collection 'texts': '${id}'.`);

    it.each(['scan', 'change stream'])('reports a document whose _id is not valid UTF-8, and handles all the others (%s)', async (way) => {
        await register();
        await startAndInsert(way, async () => {
            await insertInvalidText(source, { _id: 'bad #' });
            await source.insertMany([{ _id: 'a' }, { _id: 'valid \uFFFD' }, { _id: '日' }]);
        });
        await waitForRuns('a', 'valid \uFFFD', '日');

        await expectErrors(unreadable('bad \uFFFD'));
    });

    it('reports every such document once', async () => {
        instance.mongodash._scheduler.updateInternalOptions({ batchSize: 1 });
        await register();
        await insertInvalidText(source, { _id: 'scanned 1 #' });
        await insertInvalidText(source, { _id: 'scanned 2 #' });
        await instance.mongodash.startReactiveTasks();
        await insertInvalidText(source, { _id: 'inserted #' });
        await source.updateMany({}, { $set: { isChanged: true } });
        await source.insertOne({ _id: 'a' });
        await waitForRuns('a');

        await expectErrors(unreadable('scanned 1 \uFFFD'), unreadable('scanned 2 \uFFFD'), unreadable('inserted \uFFFD'));
    });

    it('handles the copy of such a document under the _id that the driver has read, also when the original is deleted right after', async () => {
        instance.mongodash._scheduler.updateInternalOptions({ minBatchIntervalMs: 200, batchIntervalMs: 2000 });
        await register();
        await instance.mongodash.startReactiveTasks();
        await insertInvalidText(source, { _id: 'M#ller', isBroken: true });
        await source.insertOne({ _id: 'M\uFFFDller' });
        await source.deleteOne({ isBroken: true });

        await waitForRuns('M\uFFFDller');
    });

    it('ends the task of a document with such a text in a value, and runs the other ones', async () => {
        await register();
        await instance.mongodash.startReactiveTasks();
        await insertInvalidText(source, { _id: 'a', name: '#' });
        await source.insertOne({ _id: 'b' });
        const getTask = async () => (await instance.mongodash.getReactiveTasks({ sourceDocFilter: { _id: 'a' } })).items[0];
        await waitUntil(async () => (await getTask())?.status === 'failed', { timeoutMs: 10_000, message: 'the task has failed' });
        await waitForRuns('b');

        expect(await getTask()).toMatchObject({ attempts: 2, lastError: expect.stringContaining('UTF-8') });
    });

    describe('valid text that the server cuts in its error message', () => {
        const isDue = (due: string): Document => ({ $expr: { $lt: [{ $toDate: due }, '$$NOW'] } });

        it.each(['scan', 'change stream'])('leaves out only its document (%s)', async (way) => {
            await register({ filter: isDue('$due') });
            await startAndInsert(way, () =>
                source.insertMany([
                    { _id: 'bad', due: 'září' },
                    { _id: 'good', due: '2020-01-01' },
                ]),
            );
            await waitForRuns('good');

            await expectErrors(expect.stringContaining(`document 'bad': Error parsing date string 'září'`));
        });

        it.each<[string, Partial<ReactiveTask<any>>]>([
            ['filter', { filter: isDue('září') }],
            ['watchProjection', { watchProjection: { due: { $max: ['$due', { $toDate: 'září' }] } } }],
        ])('does not hide why a %s is refused', async (_option, options) => {
            await expect(register(options)).rejects.toThrow(`Error parsing date string 'září'`);
        });
    });
});
