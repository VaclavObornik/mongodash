import { createSandbox } from 'sinon';
import { getNewInstance, wait, waitUntil } from '../testHelpers';
import { FaultyProxy } from '../testHelpersProxy';

jest.setTimeout(60_000);

const COLLECTION = 'startReplies';
const REPLY_LIMIT_MS = 1000;

describe('Reactive Tasks - a registration and a start without a reply of the database', () => {
    const sandbox = createSandbox();
    let proxy: FaultyProxy;
    let instance: ReturnType<typeof getNewInstance>;
    let handled: string[];

    beforeEach(() => {
        proxy = new FaultyProxy();
        instance = getNewInstance();
        handled = [];
        const compatibility = require('../../src/mongoCompatibility');
        const { commandReplyWithin, replyWithin } = compatibility;
        sandbox.stub(compatibility, 'replyWithin').callsFake(() => replyWithin(REPLY_LIMIT_MS));
        sandbox.stub(compatibility, 'commandReplyWithin').callsFake((client) => commandReplyWithin(client, REPLY_LIMIT_MS));
    });

    afterEach(async () => {
        proxy.wake();
        await instance.cleanUpInstance();
        proxy.stop();
        sandbox.restore();
    });

    async function init(serverSelectionTimeoutMS: number) {
        const uri = `${await proxy.start()}&serverSelectionTimeoutMS=${serverSelectionTimeoutMS}`;
        await instance.initInstance({ uri, runCronTasks: false, onInfo: () => undefined });
        const intervals = { lockHeartbeatMs: 200, minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 };
        instance.mongodash._scheduler.updateInternalOptions(intervals);
    }

    const register = () =>
        instance.mongodash.reactiveTask({
            task: COLLECTION,
            collection: COLLECTION,
            filter: { ready: true },
            watchProjection: { ready: 1 },
            debounce: 0,
            handler: async ({ docId }) => void handled.push(String(docId)),
        });

    async function expectHandles(_id: string) {
        await instance.mongodash.getCollection<{ _id: string; ready: boolean }>(COLLECTION).insertOne({ _id, ready: true });
        await waitUntil(() => handled.includes(_id), { timeoutMs: 15_000, message: 'the document was handled' });
    }

    it('rejects a start without a reply to the first question, and the next start works', async () => {
        await init(1000);
        await register();
        const { databaseName } = instance.mongodash.getMongoClient().db();

        const silenced = proxy.silenceNext((data) => data.includes('hello') && data.includes(databaseName));
        await expect(instance.mongodash.startReactiveTasks()).rejects.toThrow(/timed out/i);
        await silenced;

        await instance.mongodash.startReactiveTasks();
        await expectHandles('doc');
    });

    it.each([10_000, 0])('starts when the database comes back within the time that the client waits for it (serverSelectionTimeoutMS: %d)', async (limitMs) => {
        await init(limitMs);
        await register();
        let isAway = false;
        instance.mongodash.getMongoClient().on('serverDescriptionChanged', ({ newDescription }) => (isAway = newDescription.type === 'Unknown'));
        const comeBack = proxy.goAway();
        await waitUntil(() => isAway, { message: 'the client knows that the database is away' });

        const starting = instance.mongodash.startReactiveTasks();
        await wait(1.5 * REPLY_LIMIT_MS);
        comeBack();
        await starting;

        await expectHandles('doc');
    });

    // The driver sends an aggregation and a listing again, but not a command.
    it.each<[string, string, number]>([
        ['the kind of the collection', 'listCollections', 1],
        ['the kind of the collection, twice', 'listCollections', 2],
        ['the watchProjection', 'parsed', 2],
        ['the filter for the collection', '$unionWith', 2],
        ['the filter for the change stream', '$changeStream', 1],
        ['the filter for the change stream, twice', 'fullDocument.ready', 2],
        ['the cursor of a check', 'killCursors', 1],
    ])('registers a task after a lost reply about %s', async (_name, command, times) => {
        await init(1000);
        let isRegistered = false;
        const registering = register().then(() => (isRegistered = true));
        for (let i = 0; i < times; i++) await proxy.silenceNext(command);
        await waitUntil(() => isRegistered, { timeoutMs: 15_000, message: 'the task was registered' });
        await registering;

        await instance.mongodash.startReactiveTasks();
        await expectHandles('doc');
    });
});
