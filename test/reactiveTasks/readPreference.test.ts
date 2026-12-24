import { CommandStartedEvent, Document, MongoClient } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';

const { getConnectionString } = require('../../tools/testingDatabase');

describe('Reactive tasks - a client that reads old versions', () => {
    jest.setTimeout(30_000);

    const clientOptions = { readPreference: 'secondaryPreferred', readConcernLevel: 'majority', monitorCommands: true } as const;
    let instance: ReturnType<typeof getNewInstance>;
    let clientOfApp: MongoClient;

    beforeEach(async () => {
        clientOfApp = await new MongoClient(getConnectionString(), clientOptions).connect();
    });
    afterEach(() => Promise.all([instance.cleanUpInstance(), clientOfApp.close()]));

    it.each(['its own', 'a given'])('reads the newest documents and the newest state, with %s globalsCollection', async (kind) => {
        instance = getNewInstance();
        const globalsCollection = kind === 'a given' ? clientOfApp.db().collection('_mongodash_globals') : undefined;
        // The queries behind the metrics have their own option.
        const monitoring = { enabled: false };
        await instance.initInstance({ runCronTasks: false, onInfo: () => {}, monitoring, clientOptions, globalsCollection, collectionFactory: null } as any);
        const { mongodash } = instance;
        const reads: { command: string; mode?: string; level?: string }[] = [];
        for (const client of [mongodash.getMongoClient(), clientOfApp]) {
            client.on('commandStarted', ({ commandName, command, databaseName }: CommandStartedEvent) => {
                const isChangeStream = command.pipeline?.some((stage: Document) => stage.$changeStream);
                if (!['find', 'aggregate'].includes(commandName) || databaseName !== clientOfApp.db().databaseName || isChangeStream) return;
                reads.push({ command: `${commandName} ${command[commandName]}`, mode: command.$readPreference?.mode, level: command.readConcern?.level });
            });
        }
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

        await mongodash.getCollection<any>('items').deleteOne({ _id: 'after the start' });
        await waitUntil(() => reads.some(({ command }) => command === 'aggregate items_tasks'), { timeoutMs: 20_000, message: 'the record was looked for' });

        expect(reads.map(({ command }) => command)).toEqual(expect.arrayContaining(['aggregate items', 'find _mongodash_globals']));
        expect(reads.filter(({ mode, level }) => (mode && mode !== 'primary') || level !== 'local')).toEqual([]);
        await mongodash.getCollection('items').find().toArray();
        expect(reads[reads.length - 1]).toEqual({ command: 'find items', mode: 'secondaryPreferred', level: 'majority' });
    });
});
