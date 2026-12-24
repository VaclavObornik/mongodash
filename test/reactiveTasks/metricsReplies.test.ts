import { getNewInstance } from '../testHelpers';
import { getMetric } from '../testHelpersReactive';
import { FaultyProxy } from '../testHelpersProxy';

describe('Metrics - a reply that never comes', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let proxy: FaultyProxy;

    beforeEach(() => {
        instance = getNewInstance();
        proxy = new FaultyProxy();
    });
    afterEach(async () => {
        jest.restoreAllMocks();
        proxy.wake();
        await instance.cleanUpInstance();
        proxy.stop();
    });

    it('does not keep the queue depth from a scrape', async () => {
        await instance.initInstance({ uri: await proxy.start(), onInfo: () => {}, monitoring: { enabled: true } });
        const { getCollection, getPrometheusMetrics, reactiveTask, startReactiveTasks } = instance.mongodash;
        await getCollection('items').insertMany([{}, {}]);
        await reactiveTask({ task: 'task', collection: 'items', debounce: '1h', handler: async () => {} });
        jest.spyOn(require('../../src/mongoCompatibility'), 'replyWithin').mockReturnValue({ socketTimeoutMS: 1000 });
        await startReactiveTasks();
        const silenced = proxy.silenceNext('$group');

        const registry = await getPrometheusMetrics();
        const metrics = await registry!.getMetricsAsJSON();

        await silenced;
        expect(getMetric(metrics, 'reactive_tasks_queue_depth').values).toEqual([{ labels: { task_name: 'task', status: 'pending' }, value: 2 }]);
    });
});
