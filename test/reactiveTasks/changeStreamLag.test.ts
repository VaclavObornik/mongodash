import { ChangeStream } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';
import { getMetric } from '../testHelpersReactive';

describe('The lag of the change stream', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(() => (instance = getNewInstance()));
    afterEach(() => instance.cleanUpInstance());

    const waitForLag = (isExpected: (lag: number) => boolean) =>
        waitUntil(async () => {
            const registry = await instance.mongodash.getPrometheusMetrics();
            return isExpected(getMetric(await registry!.getMetricsAsJSON(), 'reactive_tasks_change_stream_lag_seconds').values[0]?.value as number);
        });

    it('is the age of its position when it has no events, and small when the position does not tell its time', async () => {
        await instance.initInstance({ onInfo: () => {}, monitoring: { enabled: true } });
        const { reactiveTask, startReactiveTasks, _scheduler } = instance.mongodash;
        _scheduler.updateInternalOptions({ lockHeartbeatMs: 100 });
        await reactiveTask({ task: 'task', collection: 'items', handler: async () => {} });
        await startReactiveTasks();
        await waitForLag((lag) => lag < 60);
        const stream: ChangeStream = (_scheduler as any).taskPlanner.changeStream;
        const reply = (_data: string) => {
            Object.defineProperty(stream, 'resumeToken', { value: { _data }, configurable: true });
            stream.emit('resumeTokenChanged', { _data });
        };
        const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;

        reply(`82${tenMinutesAgo.toString(16)}000000012B0429296E1404`);
        await waitForLag((lag) => lag >= 600 && lag < 660);

        reply('another format');
        await waitForLag((lag) => lag < 60);
    });
});
