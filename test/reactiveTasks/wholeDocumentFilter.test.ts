import { CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR } from '../../src';
import { getNewInstance } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

describe('reactiveTasks - a filter that reads the whole document', () => {
    const instance = getNewInstance();
    afterEach(() => instance.cleanUpInstance());

    it('keeps the change stream and the other tasks running after a delete', async () => {
        const infoCodes: string[] = [];
        await instance.initInstance({ runCronTasks: false, onInfo: ({ code }) => infoCodes.push(code) });
        const { mongodash } = instance;
        require('../../src/testing').configureForTesting();
        const processed: unknown[] = [];
        await mongodash.reactiveTask({
            task: 'large',
            collection: 'documents',
            filter: { $expr: { $gt: [{ $size: { $objectToArray: '$$ROOT' } }, 2] } },
            handler: async ({ docId }) => {
                processed.push(docId);
            },
        });
        const { waitUntilSettled } = await createPlanningProbe(mongodash);
        await mongodash.startReactiveTasks();
        await waitUntilSettled();

        const documents = mongodash.getCollection<any>('documents');
        await documents.insertMany([{ _id: 'large', a: 1, b: 1 }, { _id: 'small' }]);
        await waitUntilSettled();
        await documents.deleteOne({ _id: 'large' });
        await waitUntilSettled();
        await documents.insertOne({ _id: 'next', a: 1, b: 1 });
        await waitUntilSettled();

        expect(processed).toEqual(['large', 'next']);
        expect(infoCodes).not.toContain(CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR);
    });
});
