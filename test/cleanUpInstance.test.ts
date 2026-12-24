import { noop } from 'lodash';
import { createGate, getNewInstance, Instance } from './testHelpers';

describe('cleanUpInstance() of the test helpers', () => {
    let instance: Instance;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, onInfo: noop });
    });

    const causeError = () =>
        instance.mongodash.withTransaction(async (session) => {
            instance.mongodash.registerPostCommitHook(session, () => Promise.reject(new Error('the hook failed')));
        });

    it('rejects with an error that no test asked for', async () => {
        await causeError();

        await expect(instance.cleanUpInstance()).rejects.toThrow('the hook failed');
    });

    it('accepts an error that the test asked for', async () => {
        const onError = jest.fn();
        instance.setOnError(onError);
        await causeError();

        await instance.cleanUpInstance();

        expect(onError).toHaveBeenCalledTimes(1);
    });

    it('closes the client and rejects when the stop fails', async () => {
        const close = jest.spyOn(instance.mongodash.getMongoClient(), 'close');
        jest.spyOn(instance.mongodash._scheduler, 'stop').mockRejectedValue(new Error('the stop failed'));

        await expect(instance.cleanUpInstance()).rejects.toThrow('the stop failed');

        expect(close).toHaveBeenCalledTimes(1);
    });

    it('lets a handler end that a failed test left at a gate', async () => {
        const gate = createGate();
        await instance.mongodash.cronTask('held', '1h', gate.pass);
        const run = instance.mongodash.runCronTask('held');
        await gate.reached;

        await instance.cleanUpInstance();

        await run;
    });
});
