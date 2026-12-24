import { noop } from 'lodash';
import { OperationalTaskController } from '../../src';
import { CODE_MANUAL_TRIGGER } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance } from '../testHelpers';

describe('what a user does in the dashboard', () => {
    const { mongodash, initInstance, cleanUpInstance } = getNewInstance();
    const onInfo = jest.fn();
    let controller: OperationalTaskController;

    beforeAll(async () => {
        await initInstance({ onInfo, runCronTasks: false });
        controller = new mongodash.OperationalTaskController(mongodash._scheduler);
    });

    afterAll(() => cleanUpInstance());

    it('is reported to onInfo when it triggers a cron task', async () => {
        await mongodash.cronTask('nightly', '1h', noop);

        await controller.triggerCronTask({ taskId: 'nightly' });

        const message = "Manual intervention via Dashboard: Triggered Cron Task 'nightly'";
        expect(onInfo).toHaveBeenCalledWith({ code: CODE_MANUAL_TRIGGER, action: 'triggerCron', taskId: 'nightly', message });
    });

    it('is reported to onInfo when it retries reactive tasks', async () => {
        await controller.retryReactiveTasks({ status: 'failed' });

        const message = 'Manual intervention via Dashboard: Retry tasks matching {"status":"failed"}';
        expect(onInfo).toHaveBeenCalledWith({ code: CODE_MANUAL_TRIGGER, action: 'retry', params: { status: 'failed' }, modifiedCount: 0, message });
    });
});
