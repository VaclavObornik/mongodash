import { ObjectId } from 'mongodb';
import { getNewInstance, Instance } from './testHelpers';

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

    it('does not report a registration that fails anyway', async () => {
        await expect(mongodash.cronTask(['task'] as any, distantFuture, handler)).rejects.toThrow();
        await expect(mongodash.cronTask('task', 'not an interval', undefined as any)).rejects.toThrow();

        expect(errors).toEqual([]);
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
