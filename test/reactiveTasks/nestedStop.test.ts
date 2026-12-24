import { Collection } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';

type Order = { _id: string };

describe('Reactive tasks - a stop inside the code that it waits for', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let orders: Collection<Order>;
    let steps: string[];
    let errors: Error[];
    /** Runs in the handler, only for the first task. */
    let work: () => Promise<unknown>;

    beforeEach(() => {
        instance = getNewInstance();
        steps = [];
        errors = [];
        work = async () => {};
        instance.setOnError((error) => errors.push(error));
    });
    afterEach(() => instance.cleanUpInstance());

    async function start(options: object = {}): Promise<void> {
        await instance.initInstance({ runCronTasks: false, onInfo: () => {}, ...options });
        const { getCollection, reactiveTask, startReactiveTasks } = instance.mongodash;
        orders = getCollection<Order>('orders');
        const handler = async ({ docId }: { docId: unknown }) => {
            const currentWork = work;
            work = async () => {};
            await currentWork();
            steps.push(`${docId} ended`);
        };
        await reactiveTask({ task: 'invoice', collection: 'orders', debounce: 0, handler });
        await startReactiveTasks();
        await orders.insertOne({ _id: 'first' });
    }

    const waitUntilCompleted = (sourceDocId: string) =>
        waitUntil(async () => (await instance.mongodash.getCollection('orders_tasks').findOne({ sourceDocId }))?.status === 'completed', {
            message: `the outcome of ${sourceDocId} was stored`,
        });

    async function stop(): Promise<void> {
        await instance.mongodash.stopReactiveTasks();
        steps.push('stop resolved');
    }

    it('does not wait in the handler, and a stop from outside still does', async () => {
        let endHandler!: () => void;
        work = async () => {
            await stop();
            await new Promise<void>((resolve) => (endHandler = resolve));
        };
        await start();
        await waitUntil(() => endHandler);

        const stopFromOutside = instance.mongodash.stopReactiveTasks().then(() => steps.push('stop from outside resolved'));
        endHandler();
        await stopFromOutside;

        expect(steps).toEqual(['stop resolved', 'first ended', 'stop from outside resolved']);
        await waitUntilCompleted('first');
        expect(errors).toEqual([]);
    });

    it('does not wait in the reactiveTaskCaller', async () => {
        const reactiveTaskCaller = async (task: () => Promise<void>) => {
            await task();
            await stop();
        };

        await start({ reactiveTaskCaller });
        await waitUntilCompleted('first');

        expect(steps).toEqual(['first ended', 'stop resolved']);
    });

    it('works with a start after it', async () => {
        work = async () => {
            await stop();
            await instance.mongodash.startReactiveTasks();
            steps.push('start resolved');
        };

        await start();
        await waitUntilCompleted('first');
        await orders.insertOne({ _id: 'second' });
        await waitUntilCompleted('second');

        expect(steps).toEqual(['stop resolved', 'start resolved', 'first ended', 'second ended']);
        expect(errors).toEqual([]);
    });

    it('reports why a start in the handler has failed', async () => {
        let failure!: jest.SpyInstance;
        work = async () => {
            await stop();
            failure = jest.spyOn(instance.mongodash.getMongoClient(), 'db').mockImplementation(() => {
                throw new Error('no connection');
            });
            await instance.mongodash.startReactiveTasks();
        };

        await start();
        await waitUntil(() => errors.length > 0);
        failure.mockRestore();

        expect(errors.map(({ message }) => message)).toEqual(['no connection']);
    });

    it('waits for the handler when onInfo has called it', async () => {
        let stopped: Promise<void> | undefined;
        const onInfo = ({ message }: { message: string }) => {
            if (message.endsWith('started.') && message.includes('invoice')) stopped = stop();
        };
        work = () => new Promise((resolve) => setTimeout(resolve, 100));

        await start({ onInfo });
        await waitUntilCompleted('first');
        await stopped;

        expect(steps).toEqual(['first ended', 'stop resolved']);
    });
});
