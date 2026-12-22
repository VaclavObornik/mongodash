import { ObjectId } from 'mongodb';
import { CODE_CRON_TASK_STARTED } from '../src';
import { getNewInstance, waitUntil } from './testHelpers';
const { cleanTestingDatabases } = require('../tools/testingDatabase');

jest.setTimeout(20_000);

describe('cronTasks - start and stop while init is pending', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let infos: any[];
    let runs: number;
    let dueTaskId: string;
    let markerTaskId: string;

    beforeEach(async () => {
        await cleanTestingDatabases();
        instance = getNewInstance();
        infos = [];
        runs = 0;
        const uniqueSuffix = new ObjectId().toHexString();
        dueTaskId = `due-${uniqueSuffix}`;
        markerTaskId = `marker-${uniqueSuffix}`;
    });

    afterEach(() => instance.cleanUpInstance());

    const beginInit = () => instance.initInstance({ onInfo: (info) => infos.push(info) }, true);

    const isProcessingAnnounced = () => infos.some(({ code, taskId }) => code === CODE_CRON_TASK_STARTED && !taskId);

    async function registerDueTask() {
        const { cronTask, scheduleCronTaskImmediately } = instance.mongodash;
        await cronTask(dueTaskId, '1h', async () => {
            runs++;
        });
        await scheduleCronTaskImmediately(dueTaskId);
    }

    async function expectCronRunning() {
        await registerDueTask();
        await waitUntil(() => runs === 1);
        expect(isProcessingAnnounced()).toBe(true);
    }

    async function expectCronStopped() {
        await registerDueTask();
        await instance.mongodash.cronTask(markerTaskId, '1h', async () => undefined);
        await instance.mongodash.runCronTask(markerTaskId);
        await instance.mongodash.runCronTask(markerTaskId);
        expect(runs).toBe(0);
        expect(isProcessingAnnounced()).toBe(false);
    }

    it('runs tasks when nobody stopped them', async () => {
        await beginInit();

        await expectCronRunning();
    });

    it('keeps cron stopped when stopCronTasks was called during init', async () => {
        const initializing = beginInit();
        instance.mongodash.stopCronTasks();
        await initializing;

        await expectCronStopped();

        instance.mongodash.startCronTasks();
        await waitUntil(() => runs === 1);
    });

    it('follows the last call made during init', async () => {
        const initializing = beginInit();
        instance.mongodash.startCronTasks();
        instance.mongodash.stopCronTasks();
        await initializing;

        await expectCronStopped();
    });

    it('runs tasks when stopCronTasks was followed by startCronTasks during init', async () => {
        const initializing = beginInit();
        instance.mongodash.stopCronTasks();
        instance.mongodash.startCronTasks();
        await initializing;

        await expectCronRunning();
    });

    it('runs tasks when startCronTasks was called before init', async () => {
        instance.mongodash.startCronTasks();
        await beginInit();

        await expectCronRunning();
    });

    it('keeps cron stopped when a stop during init follows a failed init', async () => {
        await expect(instance.mongodash.init({} as any)).rejects.toThrow();
        const initializing = beginInit();
        instance.mongodash.stopCronTasks();
        await initializing;

        await expectCronStopped();
    });

    it('runs tasks when only a failed init was stopped', async () => {
        const failing = instance.mongodash.init({} as any);
        instance.mongodash.stopCronTasks();
        await expect(failing).rejects.toThrow();
        await beginInit();

        await expectCronRunning();
    });
});
