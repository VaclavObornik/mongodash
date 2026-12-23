import { CommandStartedEvent, Document } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('Reactive tasks - a client that reads from secondaries', () => {
    jest.setTimeout(30_000);

    let instance: ReturnType<typeof getNewInstance>;
    afterEach(() => instance.cleanUpInstance());

    it('reads the documents and the records from the primary, because a secondary may not have the change yet', async () => {
        instance = getNewInstance();
        const clientOptions = { readPreference: 'secondaryPreferred', monitorCommands: true };
        // The queries behind the metrics have their own option.
        const monitoring = { enabled: false };
        await instance.initInstance({ runCronTasks: false, onInfo: () => {}, monitoring, clientOptions, collectionFactory: null } as any);
        const { mongodash } = instance;
        const client = mongodash.getMongoClient();
        const dbName = client.db().databaseName;
        const reads: { command: string; mode?: string }[] = [];
        client.on('commandStarted', ({ commandName, command, databaseName }: CommandStartedEvent) => {
            const isChangeStream = command.pipeline?.some((stage: Document) => stage.$changeStream);
            if (!['find', 'aggregate'].includes(commandName) || databaseName !== dbName || isChangeStream) return;
            reads.push({ command: `${commandName} ${command[commandName]}`, mode: command.$readPreference?.mode });
        });
        const handled: unknown[] = [];
        await mongodash.getCollection<any>('items').insertOne({ _id: 'before the start', n: 1 });

        await mongodash.reactiveTask({
            task: 'task',
            collection: 'items',
            debounce: 0,
            filter: { n: { $gt: 0 } },
            handler: async ({ docId, getDocument }) => {
                await getDocument();
                handled.push(docId);
            },
        });
        await mongodash.startReactiveTasks();
        await mongodash.getCollection<any>('items').insertOne({ _id: 'after the start', n: 1 });
        await waitUntil(() => handled.length === 2, { timeoutMs: 20_000, message: 'both documents were handled' });

        expect(reads.map(({ command }) => command)).toEqual(expect.arrayContaining(['aggregate items', 'aggregate items_tasks', 'find _mongodash_globals']));
        expect(reads.filter(({ mode }) => mode && mode !== 'primary')).toEqual([]);
        await mongodash.getCollection('items').find().toArray();
        expect(reads[reads.length - 1]).toEqual({ command: 'find items', mode: 'secondaryPreferred' });
    });
});
