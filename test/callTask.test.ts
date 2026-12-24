import { callTask } from '../src/callTask';
import { createGate } from './testHelpers';

describe('callTask', () => {
    const failure = new Error('task failed');
    const succeed = async () => undefined;
    const fail = async () => {
        throw failure;
    };

    it.each<[string, (task: () => Promise<void>) => unknown]>([
        ['returns its promise', (task) => task()],
        ['does not return its promise', (task) => void task()],
        ['swallows its error', (task) => task().catch(() => undefined)],
    ])('ends with the result of the task when the caller %s', async (_name, caller) => {
        await expect(callTask(caller, succeed, 'invoices')).resolves.toBeUndefined();
        await expect(callTask(caller, fail, 'invoices')).rejects.toBe(failure);
    });

    it('waits for a task that the caller did not wait for', async () => {
        const gate = createGate();
        let hasEnded = false;
        const run = callTask((task) => void task(), gate.pass, 'invoices').then(() => (hasEnded = true));

        await new Promise(setImmediate);
        expect(hasEnded).toBe(false);

        gate.open();
        await run;
    });

    it('takes the result of the last call when the caller repeats the task', async () => {
        const results = [fail, succeed];
        const callTwice = (task: () => Promise<void>) => task().catch(task);
        await expect(callTask(callTwice, () => results.shift()!(), 'invoices')).resolves.toBeUndefined();
    });

    it.each([
        ['returns', () => undefined],
        ['resolves', async () => undefined],
    ])('rejects when the caller %s without a call', async (_name, caller) => {
        await expect(callTask(caller, succeed, 'invoices')).rejects.toThrow("ended without calling the task 'invoices'");
    });

    it('rejects at once when the caller rejects while the task still runs', async () => {
        const timeLimit = new Error('time limit');
        const caller = async (task: () => Promise<void>) => {
            void task();
            throw timeLimit;
        };
        await expect(callTask(caller, () => new Promise(() => undefined), 'invoices')).rejects.toBe(timeLimit);
    });

    it('leaves no unhandled rejection when a task fails that the caller does not wait for', async () => {
        const unhandled = jest.fn();
        process.on('unhandledRejection', unhandled);
        const caller = async (task: () => Promise<void>) => {
            void task();
            await new Promise(setImmediate);
            throw new Error('time limit');
        };

        await expect(callTask(caller, fail, 'invoices')).rejects.toThrow('time limit');
        await new Promise(setImmediate);

        process.off('unhandledRejection', unhandled);
        expect(unhandled).not.toHaveBeenCalled();
    });

    it('runs a task that is called after the caller has ended', async () => {
        const late = createGate();
        const caller = (task: () => Promise<void>) => void setImmediate(task);
        await expect(callTask(caller, late.pass, 'invoices')).rejects.toThrow('ended without calling');
        await late.reached;
    });
});
