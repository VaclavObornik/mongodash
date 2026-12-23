import { ObjectId } from 'mongodb';
import { getNewInstance, Instance, waitUntil } from './testHelpers';

const distantFuture = () => new Date('2100-01-01');
const handler = async () => undefined;

describe('cronTask - arguments', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let errors: string[];

    beforeEach(async () => {
        errors = [];
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError(({ message }) => errors.push(message));
        await instance.initInstance({ runCronTasks: false });
    });

    afterEach(() => instance.cleanUpInstance());

    it.each([
        ['undefined', undefined],
        ['object', {}],
        ['object', new Date()],
        ['object', new ObjectId()],
        ['function', () => 'task'],
    ])('registers a task whose id is of the type %s, and reports it once', async (type, taskId) => {
        await mongodash.cronTask(taskId as string, distantFuture, handler);
        await mongodash.cronTask('another', distantFuture, handler);

        expect(mongodash.getRegisteredCronTaskIds()).toContain(taskId);
        expect(errors).toEqual([
            `The id of a cron task must be a string, not a value of the type ${type}. The task will never run. Version 3.0 refuses such an id.`,
        ]);
    });

    it.each([
        ['undefined', undefined],
        ['object', null],
        ['string', 'task'],
        ['object', {}],
    ])('registers a task that is a value of the type %s, and reports it once', async (type, task) => {
        await mongodash.cronTask('task', distantFuture, task as any);

        expect(mongodash.getRegisteredCronTaskIds()).toEqual(['task']);
        expect(errors).toEqual([
            `The cron task 'task' must be a function, not a value of the type ${type}. Every run will fail. Version 3.0 refuses such a task.`,
        ]);
        await expect(mongodash.runCronTask('task')).rejects.toThrow('task.task is not a function');
    });

    it('does not report every attempt to run a task whose id is not a string', async () => {
        await mongodash.cronTask(new ObjectId() as any, () => new Date(), handler);
        await mongodash.cronTask('another', distantFuture, handler);

        mongodash.startCronTasks();
        const cronTasks = mongodash.getCollection<any>('cronTasks');
        await waitUntil(() => cronTasks.findOne({ lockedTill: { $ne: null } }), { intervalMs: 10, message: 'the task is found' });
        await mongodash.runCronTask('another');

        expect(errors).toEqual([expect.stringContaining('The id of a cron task must be a string')]);
    });

    it('rejects runCronTask() with an id that is not a string', async () => {
        const taskId = new ObjectId() as any;
        await mongodash.cronTask(taskId, distantFuture, handler);

        await expect(mongodash.runCronTask(taskId)).rejects.toThrow(`The cron task '${taskId}' cannot run, because its id is not a string.`);
    });

    it('does not report a registration that fails anyway', async () => {
        await expect(mongodash.cronTask(['task'] as any, distantFuture, handler)).rejects.toThrow();
        await expect(mongodash.cronTask('task', 'not an interval', undefined as any)).rejects.toThrow();

        expect(errors).toEqual([]);
    });

    it('an interval longer than the longest timer of Node.js does not make the scheduler spin', async () => {
        const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
        try {
            await mongodash.cronTask('task', '60 days', handler);
            const findOne = jest.spyOn(mongodash.getCollection('cronTasks'), 'findOne');
            mongodash.startCronTasks();
            await waitUntil(() => findOne.mock.results.length > 0, { intervalMs: 10, message: 'the scheduler looks for the next run' });
            await findOne.mock.results[0].value;
            await mongodash.runCronTask('task');

            expect(setTimeoutSpy.mock.calls.filter(([, ms]) => ms! >= 2 ** 31)).toEqual([]);
        } finally {
            setTimeoutSpy.mockRestore();
        }
    });

    it.each([
        ['an empty string', ''],
        ['a number', 5],
        ['zero', 0],
        ['a boolean', true],
        ['null', null],
    ])('still runs a task whose id is %s', async (_name, taskId) => {
        let runs = 0;
        await mongodash.cronTask(taskId as string, distantFuture, async () => void runs++);

        await mongodash.runCronTask(taskId as string);

        expect(runs).toBe(1);
        expect(errors).toEqual([]);
    });
});
