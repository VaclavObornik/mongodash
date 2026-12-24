import { noop } from 'lodash';
import { getNewInstance, waitUntil } from '../testHelpers';
import { FaultyProxy } from '../testHelpersProxy';

jest.mock('../../src/mongoCompatibility', () => ({
    ...jest.requireActual('../../src/mongoCompatibility'),
    replyWithin: () => ({ socketTimeoutMS: 1000 }),
}));
jest.setTimeout(20_000);

const GLOBALS = '_mongodash_globals';

describe('Metrics - replies that never come', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let proxy: FaultyProxy;

    beforeEach(async () => {
        proxy = new FaultyProxy();
        const uri = await proxy.start();
        instance = getNewInstance();
        mongodash = instance.mongodash;
        await instance.initInstance({ uri, runCronTasks: false, onInfo: noop, monitoring: { enabled: true, pushIntervalMs: 200 } });
        await mongodash.reactiveTask({ task: 'pay', collection: 'orders', handler: async () => undefined });
        await mongodash.startReactiveTasks();
    });
    afterEach(async () => {
        await instance.cleanUpInstance();
        proxy.stop();
    });

    const request = (command: string, collection: string, content: string) => (data: Buffer) =>
        [`\x02${command}\0`, `\0${collection}\0`, content].every((text) => data.includes(text));

    it.each([
        ['a save of the counts', request('update', GLOBALS, 'saves')],
        ['a save of the queue', request('update', GLOBALS, 'leaderId')],
        ['the question for the totals', request('find', GLOBALS, 'totals')],
        ['the question for the queue', request('aggregate', 'orders_tasks', 'dueAt')],
        ['the question for the state of the planner', request('find', GLOBALS, '_mongodash_planner_state')],
    ])('do not stop the metrics after %s', async (_, isLost) => {
        const collector = (mongodash._scheduler as any).metricsCollector;
        const silenced = proxy.silenceNext(isLost);
        collector.recordRetry('pay');
        const scraping = mongodash.getPrometheusMetrics();
        await silenced;
        const silencedAt = new Date();

        await scraping;

        await waitUntil(async () => {
            const { globalStats } = await mongodash.getCollection<any>(GLOBALS).findOne({ _id: 'reactive_tasks_metrics_registry' });
            return globalStats.updatedAt > silencedAt;
        });
        const registry = await mongodash.getPrometheusMetrics();
        expect(await registry!.metrics()).toContain('reactive_tasks_retries_total{task_name="pay"} 1');
    });
});
