import { Collection } from 'mongodb';
import { getNewInstance } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

jest.setTimeout(20_000);

describe('Reactive tasks - a definition counts as it was at the registration', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let messages: Collection<any>;
    let probe: Awaited<ReturnType<typeof createPlanningProbe>>;
    let runs: string[];

    beforeEach(async () => {
        runs = [];
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        instance.mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        messages = instance.mongodash.getCollection('messages');
        probe = await createPlanningProbe(instance.mongodash);
    });
    afterEach(() => instance.cleanUpInstance());

    const register = (task: string, options: object) =>
        instance.mongodash.reactiveTask({
            task,
            collection: 'messages',
            debounce: 0,
            handler: async ({ docId }) => void runs.push(`${task}: ${docId}`),
            ...options,
        });

    const getRunsForMessages = async () => {
        await instance.mongodash.startReactiveTasks();
        await messages.insertMany(['mail', 'sms', 'push'].map((type) => ({ _id: type, type, price: 1 })));
        await probe.waitUntilSettled();
        return runs.sort();
    };

    it('reads the getters, the methods and the own fields of a class', async () => {
        class SendMail {
            debounce = 0;
            constructor(private readonly log: string[]) {}
            get task() {
                return 'send-mail';
            }
            get collection() {
                return 'messages';
            }
            get filter() {
                return { type: 'mail' };
            }
            get watchProjection() {
                return { type: 1 };
            }
            get evolution() {
                return { handlerVersion: 7 };
            }
            noteRun(docId: unknown) {
                this.log.push(`${this.task}: ${docId}`);
            }
            async handler({ docId }: { docId: unknown }) {
                this.noteRun(docId);
            }
        }
        await instance.mongodash.reactiveTask(new SendMail(runs) as any);
        expect(await getRunsForMessages()).toEqual(['send-mail: mail']);

        await messages.updateMany({}, { $inc: { price: 1 } });
        await probe.waitUntilSettled();
        expect(runs).toEqual(['send-mail: mail']);
        expect(instance.mongodash._scheduler.getRegistry().getTask('send-mail')!.evolution).toEqual({ handlerVersion: 7 });
    });

    it.each<[string, () => object]>([
        ['one object', () => ({})],
        ['one object without a prototype', () => Object.create(null)],
    ])('keeps the filter of each task when they share %s', async (_, createObject) => {
        const filter: { type?: string } = createObject();
        for (const type of ['mail', 'sms', 'push']) {
            filter.type = type;
            await register(`send-${type}`, { filter });
        }
        expect(await getRunsForMessages()).toEqual(['send-mail: mail', 'send-push: push', 'send-sms: sms']);
    });

    it('keeps the watchProjection of each task when they share one object', async () => {
        const watchProjection: { type?: 1; price?: 1 } = { type: 1 };
        await register('on-type', { filter: { type: 'mail' }, watchProjection });
        delete watchProjection.type;
        watchProjection.price = 1;
        await register('on-price', { filter: { type: 'mail' }, watchProjection });
        expect(await getRunsForMessages()).toEqual(['on-price: mail', 'on-type: mail']);

        await messages.updateMany({}, { $inc: { price: 1 } });
        await probe.waitUntilSettled();
        expect(runs.sort()).toEqual(['on-price: mail', 'on-price: mail', 'on-type: mail']);
    });

    it('does not see a list inside the filter that grows later', async () => {
        const types = ['sms'];
        await register('send', { filter: { type: { $in: types } } });
        types.push('mail');
        expect(await getRunsForMessages()).toEqual(['send: sms']);
    });

    it('keeps a value of the filter that has its own toBSON()', async () => {
        class MessageType {
            constructor(private readonly name: string) {}
            toBSON() {
                return this.name;
            }
        }
        await register('send', { filter: { type: new MessageType('push') } });
        expect(await getRunsForMessages()).toEqual(['send: push']);
    });
});
