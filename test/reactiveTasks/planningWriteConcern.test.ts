import { Collection, CommandStartedEvent, Document, MongoClientOptions, Timestamp } from 'mongodb';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { surviveFailover } from '../../src/reactiveTasks/surviveFailover';
import { getNewInstance, waitUntil } from '../testHelpers';

type Item = { _id: string; tags?: string[] };
type Write = { target: string; update: string; writeConcern?: Document };

const LOSE_POSITION = '{"$unset":{"streamState.resumeToken"';
const NOTE_REFUSED_DOCUMENT = '{"$set":{"tasks.task.hasRefusedDocuments":true';
const REQUIRE_SCAN = '{"$unset":{"reconciliation.task"';
const SAVE_POSITION = '{"$set":{"streamState.resumeToken"';

describe('Write concern of the planner', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let writes: Write[];

    beforeEach(() => (instance = getNewInstance()));
    afterEach(() => instance.cleanUpInstance());

    async function init(clientOptions: MongoClientOptions): Promise<void> {
        await instance.initInstance({ onInfo: () => {}, clientOptions: { ...clientOptions, monitorCommands: true } });
        writes = [];
        const note = (target: string, update: unknown, { writeConcern }: Document) => writes.push({ target, update: JSON.stringify(update), writeConcern });
        instance.mongodash.getMongoClient().on('commandStarted', ({ commandName, command }: CommandStartedEvent) => {
            if (command.pipeline?.some(({ $merge }: Document) => $merge)) note('planning', command.pipeline, command);
            if (commandName === 'update') command.updates.forEach(({ q, u }: Document) => note(q._id ?? command.update, u, command));
            if (commandName === 'findAndModify') note(command.findAndModify, command.update, command);
        });
    }

    const getWriteConcerns = (target: string, update = '') =>
        writes.filter((write) => write.target === target && write.update.startsWith(update)).map(({ writeConcern }) => writeConcern);

    it('is the majority for everything that the change stream moves on from, also when the client writes with w: 1', async () => {
        const errors: string[] = [];
        instance.setOnError(({ message }) => errors.push(message));
        await init({ w: 1 });
        const { getCollection, reactiveTask, startReactiveTasks } = instance.mongodash;
        const items = getCollection<Item>('items');
        const lostPosition = { streamState: { startOperationTime: new Timestamp({ t: 1, i: 1 }) } };
        await getCollection<Document & { _id: string }>('_mongodash_globals').insertOne({ _id: PLANNER_STATE_DOC_ID, ...lostPosition });
        const handler = jest.fn();
        await reactiveTask({ task: 'task', collection: 'items', filter: { $expr: { $in: ['a', '$tags'] } }, debounce: 0, handler });
        await items.insertOne({ _id: 'found by the scan', tags: ['a'] });

        await startReactiveTasks();
        writes = writes.filter(({ update }) => !update.startsWith(REQUIRE_SCAN));
        await items.insertMany([{ _id: 'good', tags: ['a'] }, { _id: 'bad' }]);
        await waitUntil(() => getWriteConcerns(PLANNER_STATE_DOC_ID, NOTE_REFUSED_DOCUMENT).length > 0);
        await items.insertMany(Array.from({ length: 20 }, (_, i) => ({ _id: `one of many bad ones ${i}` })));
        await waitUntil(() => getWriteConcerns(PLANNER_STATE_DOC_ID, REQUIRE_SCAN).length > 0);
        await waitUntil(() => handler.mock.calls.length === 2);

        const majority = [
            getWriteConcerns('planning'),
            ...[LOSE_POSITION, NOTE_REFUSED_DOCUMENT, REQUIRE_SCAN].map((update) => getWriteConcerns(PLANNER_STATE_DOC_ID, update)),
        ];
        expect(majority).toEqual(majority.map(() => expect.arrayContaining([{ w: 'majority' }])));
        expect(majority.flat()).toEqual(majority.flat().map(() => ({ w: 'majority' })));
        const others = [...getWriteConcerns('items_tasks'), ...getWriteConcerns(PLANNER_STATE_DOC_ID, SAVE_POSITION)];
        expect(others).toEqual(others.map(() => ({ w: 1 })));
        expect(errors).toEqual([expect.stringContaining('Critical error'), expect.stringContaining('refuses some documents')]);
    });

    it('is the majority also for the scan of a source collection that was replaced', async () => {
        await init({ w: 1 });
        const { getCollection, reactiveTask, startReactiveTasks } = instance.mongodash;
        await reactiveTask({ task: 'task', collection: 'items', handler: async () => {} });
        await startReactiveTasks();
        writes = [];

        await getCollection<Item>('newItems').insertOne({ _id: 'good' });
        await getCollection('newItems')
            .aggregate([{ $out: 'items' }])
            .toArray();

        await waitUntil(() => getWriteConcerns(PLANNER_STATE_DOC_ID, REQUIRE_SCAN).length > 0);
        expect(getWriteConcerns(PLANNER_STATE_DOC_ID, REQUIRE_SCAN)).toEqual([{ w: 'majority' }]);
    });

    it.each([undefined, { w: 1 }, { w: 'oneDataCenter' }])('is the majority for a client with %j', (writeConcern) => {
        expect(surviveFailover({ writeConcern } as Pick<Collection, 'writeConcern'>)).toEqual({ writeConcern: { w: 'majority' } });
    });

    it('keeps the limit of the app', async () => {
        await init({ w: 'majority', wtimeoutMS: 5000 });
        const { getCollection, reactiveTask, startReactiveTasks } = instance.mongodash;
        await getCollection<Item>('items').insertOne({ _id: 'good' });
        await reactiveTask({ task: 'task', collection: 'items', handler: async () => {} });

        await startReactiveTasks();

        expect(getWriteConcerns('planning')).toEqual([{ w: 'majority', wtimeout: 5000 }]);
    });
});
