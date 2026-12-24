import { getNewInstance, waitUntil } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

type Case = { mistake: string; options: Record<string, unknown>; runsFor: string[]; message: RegExp };

const every = ['active', 'number', 'other'];
describe('reactiveTasks - mistakes that 2.x has always accepted', () => {
    const cases: Case[] = [
        {
            mistake: 'a cleanup policy that is a text',
            options: { cleanupPolicy: 'never' },
            runsFor: every,
            message: /'cleanupPolicy' must be an object, got 'never'/,
        },
        { mistake: 'a cleanup policy that is true', options: { cleanupPolicy: true }, runsFor: every, message: /'cleanupPolicy' must be an object, got true/ },
        {
            mistake: 'an unknown deleteWhen',
            options: { cleanupPolicy: { deleteWhen: 'Never' } },
            runsFor: every,
            message: /'cleanupPolicy.deleteWhen' must be one of .*, got 'Never'.* 'sourceDocumentDeleted' is used now/,
        },
        { mistake: 'a handler version of NaN', options: { evolution: { handlerVersion: NaN } }, runsFor: every, message: /'evolution.handlerVersion' must be/ },
        { mistake: 'a missing handler', options: { handler: undefined }, runsFor: [], message: /'handler' must be a function, got undefined/ },
    ];

    const instance = getNewInstance();
    const errors: string[] = [];
    const processed: Record<string, string[]> = {};

    beforeAll(async () => {
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
        instance.mongodash.configureForTesting();
        for (const [index, { mistake, options }] of cases.entries()) {
            processed[mistake] = [];
            const handler = async ({ docId }: { docId: unknown }) => {
                processed[mistake].push(String(docId));
            };
            await instance.mongodash.reactiveTask({ task: `mistake-${index}`, collection: 'mistakes', handler, ...options } as any);
        }
        const { waitUntilPlanned } = await createPlanningProbe(instance.mongodash);
        await instance.mongodash.startReactiveTasks();
        await waitUntilPlanned();

        await instance.mongodash
            .getCollection<any>('mistakes')
            .insertMany([{ _id: 'active', a: 'active', tags: ['x', 'y'] }, { _id: 'number', a: 5, tags: [] }, { _id: 'other' }]);
        await waitUntilPlanned();
        const tasks = instance.mongodash.getCollection('mistakes_tasks');
        await waitUntil(async () => (await tasks.countDocuments({ lastFinalizedAt: null })) === 0, { message: 'every task ran once' });
    }, 30000);

    afterAll(() => instance.cleanUpInstance());

    it.each(cases)('keeps the behavior and reports $mistake', ({ mistake, runsFor, message }) => {
        expect(processed[mistake].sort()).toEqual(runsFor);
        const index = cases.findIndex((item) => item.mistake === mistake);
        const reported = errors.filter((error) => error.startsWith(`Task 'mistake-${index}': `));
        expect(reported).toEqual([expect.stringMatching(message)]);
        expect(reported[0]).toMatch(/ now[ ,.:].*Version 3\.0 will refuse it\.$/);
    });

    it('runs a task whose name is a number', async () => {
        const other = getNewInstance();
        const messages: string[] = [];
        other.setOnError((error) => messages.push(error.message));
        await other.initInstance({ runCronTasks: false, onInfo: () => {} });
        other.mongodash.configureForTesting();
        const runs: unknown[] = [];
        const handler = async ({ docId }: { docId: unknown }) => {
            runs.push(docId);
        };
        try {
            await other.mongodash.reactiveTask({ task: 5, collection: 'numbered', handler } as any);
            await other.mongodash.getCollection<any>('numbered').insertOne({ _id: 'doc' });
            await other.mongodash.startReactiveTasks();
            await waitUntil(() => runs.length === 1, { timeoutMs: 15000, message: 'the task ran' });
        } finally {
            await other.cleanUpInstance();
        }
        expect(messages).toEqual([expect.stringMatching(/'task' must be a string, got 5/)]);
    }, 30000);

    describe('only reported', () => {
        const report = async (getOptions: (mongodash: typeof instance.mongodash) => Record<string, unknown>): Promise<string> => {
            const other = getNewInstance();
            const messages: string[] = [];
            other.setOnError((error) => messages.push(error.message));
            await other.initInstance({ runCronTasks: false, onInfo: () => {} }, true);
            try {
                await other.mongodash.reactiveTask({ task: 'tested', collection: 'mistakes', handler: async () => {}, ...getOptions(other.mongodash) } as any);
                expect(other.mongodash._scheduler.getRegistry().getTask('tested')).toBeDefined();
                expect(messages).toHaveLength(1);
                return messages[0];
            } finally {
                await other.cleanUpInstance();
            }
        };

        it.each([NaN, 1.5, Infinity, '2.5'])('a history limit of %s', async (executionHistoryLimit) => {
            expect(await report(() => ({ executionHistoryLimit }))).toMatch(/'executionHistoryLimit' must be an integer/);
        });

        it('a collection of another database', async () => {
            const message = await report((mongodash) => ({ collection: mongodash.getMongoClient().db('mongodashOther').collection('mistakes') }));
            expect(message).toMatch(/in the database 'mongodashOther'.* The task runs for the collection 'mistakes' in/);
        });
    });
});
