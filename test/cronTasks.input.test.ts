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

    async function expectNothingRegistered() {
        expect(mongodash.getRegisteredCronTaskIds()).toEqual([]);
        expect(await mongodash.getCollection('cronTasks').countDocuments()).toBe(0);
        expect(errors).toEqual([]);
    }

    it.each([
        ['undefined', undefined],
        ['object', {}],
        ['object', new Date()],
        ['object', new ObjectId()],
        ['object', ['task']],
        ['bigint', BigInt(5)],
        ['function', () => 'task'],
        ['symbol', Symbol('task')],
    ])('refuses a task whose id is of the type %s', async (type, taskId) => {
        const registration = mongodash.cronTask(taskId as string, distantFuture, handler);

        await expect(registration).rejects.toThrow(`The id of a cron task must be a string or a number, not a value of the type ${type}.`);
        await expectNothingRegistered();
    });

    it.each([
        ['undefined', undefined],
        ['object', null],
        ['string', 'task'],
        ['object', {}],
    ])('refuses a task that is a value of the type %s', async (type, task) => {
        const registration = mongodash.cronTask('task', distantFuture, task as any);

        await expect(registration).rejects.toThrow(`The cron task 'task' must be a function, not a value of the type ${type}.`);
        await expectNothingRegistered();
    });

    it('refuses null as the id', async () => {
        await expect(mongodash.cronTask(null as any, distantFuture, handler)).rejects.toThrow('The id of a cron task must be a string or a number, not null.');
        await expectNothingRegistered();
    });

    it('refuses them also before init()', async () => {
        const { mongodash: notInitialized } = getNewInstance();

        await expect(notInitialized.cronTask(undefined as any, distantFuture, handler)).rejects.toThrow('must be a string');
    });

    describe('for an id that is registered twice without await', () => {
        let runs: string[];
        const register = (task: string) => instance.mongodash.cronTask('task', distantFuture, async () => void runs.push(task));
        const registerTwice = () => Promise.allSettled([register('first'), register('second')]);

        beforeEach(() => {
            runs = [];
        });

        async function expectOnlyFirst([first, second]: PromiseSettledResult<void>[]) {
            expect(first.status).toBe('fulfilled');
            expect(second).toEqual({ status: 'rejected', reason: new Error("The taskId 'task' is already used.") });
            await instance.mongodash.runCronTask('task');
            expect(runs).toEqual(['first']);
        }

        it('refuses the second task', async () => {
            await expectOnlyFirst(await registerTwice());
        });

        it('refuses the second task also before init()', async () => {
            await instance.cleanUpInstance();
            instance = getNewInstance();

            const registrations = registerTwice();
            await instance.initInstance({ runCronTasks: false });

            await expectOnlyFirst(await registrations);
        });
    });

    it('a registration that failed can be repeated with the same id', async () => {
        await expect(mongodash.cronTask('task', 'every now and then', handler)).rejects.toThrow(
            "Cron task 'task': Invalid interval. 'every now and then' is not a duration.",
        );

        await mongodash.cronTask('task', distantFuture, handler);

        expect(mongodash.getRegisteredCronTaskIds()).toEqual(['task']);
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
    ])('still runs a task whose id is %s', async (_name, taskId) => {
        let runs = 0;
        await mongodash.cronTask(taskId as string, distantFuture, async () => void runs++);

        await mongodash.runCronTask(taskId as string);

        expect(runs).toBe(1);
        expect(errors).toEqual([]);
    });
});
