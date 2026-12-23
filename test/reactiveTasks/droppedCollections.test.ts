import { Collection, Db } from 'mongodb';
import { createSandbox, SinonSpy } from 'sinon';
import { getNewInstance, waitUntil } from '../testHelpers';

jest.setTimeout(30_000);

const SOURCE = 'dropped';

describe('Reactive Tasks - collections dropped while the tasks run', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let db: Db;
    let source: Collection<any>;
    let handled: Set<string>;
    let errors: Error[];
    let messages: string[];
    let watch: SinonSpy;

    beforeEach(async () => {
        instance = getNewInstance();
        handled = new Set();
        errors = [];
        messages = [];
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, monitoring: { enabled: false }, onInfo: ({ message }: any) => messages.push(message) });
        instance.mongodash._scheduler.updateInternalOptions({
            lockHeartbeatMs: 200,
            minPollMs: 10,
            maxPollMs: 50,
            jitterMs: 1,
            minBatchIntervalMs: 10,
            batchIntervalMs: 20,
        });
        db = instance.mongodash.getMongoClient().db();
        source = instance.mongodash.getCollection(SOURCE);
        await instance.mongodash.reactiveTask({
            collection: SOURCE,
            task: 'droppedTask',
            debounce: 0,
            handler: async ({ docId }) => {
                handled.add(String(docId));
            },
        });
        watch = sandbox.spy(Object.getPrototypeOf(db), 'watch');
        await instance.mongodash.startReactiveTasks();
        await source.insertOne({ _id: 'before' });
        await waitUntilHandled('before');
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
        sandbox.restore();
    });

    const waitUntilHandled = (id: string) => waitUntil(() => handled.has(id), { timeoutMs: 15000, message: `${id} was handled` });

    async function expectIndexes() {
        const names = (await db.collection(`${SOURCE}_tasks`).indexes()).map(({ name }) => name);
        expect(names).toEqual(expect.arrayContaining(['polling_idx', 'sourceDocId_1_task_1']));
    }

    it('creates the indexes again when the tasks collection was dropped', async () => {
        await db.collection(`${SOURCE}_tasks`).drop();

        await source.insertOne({ _id: 'after' });

        await waitUntilHandled('after');
        await expectIndexes();
        expect(errors).toEqual([]);
        expect(watch.callCount).toBe(1);
    });

    it('goes on after the whole database was dropped', async () => {
        await db.dropDatabase();

        await source.insertOne({ _id: 'after' });

        await waitUntilHandled('after');
        await expectIndexes();
        const starts = () => messages.filter((message) => message === 'Reactive task planner started.').length;
        const startsWhenHandled = starts();
        errors = [];
        await source.insertOne({ _id: 'later' });
        await waitUntilHandled('later');
        expect(starts()).toBeLessThanOrEqual(startsWhenHandled + 1);
        expect(errors).toEqual([]);
    });
});
