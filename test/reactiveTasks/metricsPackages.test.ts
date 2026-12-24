import { find, map, noop, uniqueId } from 'lodash';
import { Document } from 'mongodb';
import { InitOptions, PrometheusClient } from '../../src';
import { getNewInstance, waitUntil } from '../testHelpers';
import { getMetric, getMetricValue } from '../testHelpersReactive';

const OLD_PACKAGE = 'prom-client';
const NEW_PACKAGE = '@prometheus-io/client';

type Instance = ReturnType<typeof getNewInstance>;

function setInstalledPackages(...installed: string[]): void {
    for (const name of [OLD_PACKAGE, NEW_PACKAGE]) {
        if (installed.includes(name)) {
            jest.dontMock(name);
        } else {
            jest.doMock(name, () => {
                throw new Error(`Cannot find module '${name}'`);
            });
        }
    }
}

function mockPackagesWithSpy(): jest.Mock {
    const loadPackage = jest.fn(() => ({}));
    jest.doMock(OLD_PACKAGE, loadPackage);
    jest.doMock(NEW_PACKAGE, loadPackage);
    return loadPackage;
}

describe('Reactive Task metrics packages', () => {
    let instances: Instance[];
    let errors: Error[];
    let globalsCollection: string;

    beforeEach(() => {
        globalsCollection = uniqueId('_mongodash_globals_');
        instances = [];
        errors = [];
    });

    afterEach(async () => {
        for (const instance of instances) {
            await instance.cleanUpInstance();
        }
        setInstalledPackages(OLD_PACKAGE, NEW_PACKAGE);
    });

    async function createInstance(monitoring?: InitOptions['monitoring']): Promise<Instance> {
        const instance = getNewInstance();
        const keepDatabase = instances.length > 0;
        instances.push(instance);
        await instance.initInstance({ globalsCollection, onError: (e) => errors.push(e), onInfo: noop, monitoring }, { keepDatabase });
        return instance;
    }

    async function runOneTask(instance: Instance): Promise<void> {
        let handled = false;
        const collection = instance.mongodash.getCollection('metricsPackages');
        await instance.mongodash.reactiveTask({
            collection,
            task: 'packageTask',
            debounce: 0,
            handler: async () => {
                handled = true;
            },
        });
        await instance.mongodash.startReactiveTasks();
        await collection.insertOne({ _id: 'doc' } as Document);
        await waitUntil(() => handled, { message: 'the task was handled' });
    }

    async function scrapeProcessedTask(instance: Instance) {
        return waitUntil(
            async () => {
                const registry = await instance.mongodash.getPrometheusMetrics();
                const duration = find(await registry?.getMetricsAsJSON(), { name: 'reactive_tasks_duration_seconds' });
                return duration && getMetricValue(duration, { task_name: 'packageTask', status: 'success', le: '+Inf' }, false) ? registry : null;
            },
            { message: 'the task was recorded in the metrics' },
        );
    }

    for (const scrapeMode of ['local', 'cluster'] as const) {
        it(`reports all metrics through @prometheus-io/client when prom-client is not installed (${scrapeMode} mode)`, async () => {
            setInstalledPackages(NEW_PACKAGE);
            const instance = await createInstance({ enabled: true, scrapeMode });
            await runOneTask(instance);

            const registry = await scrapeProcessedTask(instance);

            expect(registry).toBeInstanceOf(require(NEW_PACKAGE).Registry);
            expect(registry.contentType).toBe('text/plain; version=0.0.4; charset=utf-8');
            expect(await registry.metrics()).toMatch(/reactive_tasks_duration_seconds_count\{.*task_name="packageTask".*\} 1/);
            expect(map(await registry.getMetricsAsJSON(), 'name').sort()).toEqual([
                'reactive_tasks_change_stream_lag_seconds',
                'reactive_tasks_duration_seconds',
                'reactive_tasks_flush_failures_total',
                'reactive_tasks_global_lag_seconds',
                'reactive_tasks_last_reconciliation_timestamp_seconds',
                'reactive_tasks_leader_elections_total',
                'reactive_tasks_lock_lost_total',
                'reactive_tasks_queue_depth',
                'reactive_tasks_retries_total',
                'reactive_tasks_stream_errors_total',
            ]);
            expect(errors).toEqual([]);
        }, 20000);
    }

    it('uses @prometheus-io/client when both packages are installed', async () => {
        const instance = await createInstance({ enabled: true, scrapeMode: 'local' });
        await instance.mongodash.startReactiveTasks();

        expect(await instance.mongodash.getPrometheusMetrics()).toBeInstanceOf(require(NEW_PACKAGE).Registry);
        expect(errors).toEqual([]);
    });

    it('uses prom-client when the installed @prometheus-io/client does not load', async () => {
        jest.doMock(NEW_PACKAGE, () => {
            throw new SyntaxError('Unexpected token');
        });
        const instance = await createInstance({ enabled: true, scrapeMode: 'local' });
        await instance.mongodash.startReactiveTasks();

        expect(await instance.mongodash.getPrometheusMetrics()).toBeInstanceOf(require(OLD_PACKAGE).Registry);
        expect(errors).toEqual([]);
    });

    for (const packageName of [OLD_PACKAGE, NEW_PACKAGE]) {
        it(`uses ${packageName} passed as the client option and loads nothing else`, async () => {
            const client = jest.requireActual(packageName);
            const loadPackage = mockPackagesWithSpy();
            const instance = await createInstance({ enabled: true, scrapeMode: 'cluster', client });
            await runOneTask(instance);

            expect(await scrapeProcessedTask(instance)).toBeInstanceOf(client.Registry);
            expect(loadPackage).not.toHaveBeenCalled();
            expect(errors).toEqual([]);
        });
    }

    it('reports a client option that is not a Prometheus client but keeps running tasks', async () => {
        const { Registry, Counter } = jest.requireActual(NEW_PACKAGE);
        const loadPackage = mockPackagesWithSpy();
        const instance = await createInstance({ enabled: true, client: { Registry, Counter } as unknown as PrometheusClient });
        await runOneTask(instance);

        expect(await instance.mongodash.getPrometheusMetrics()).toBeNull();
        expect(loadPackage).not.toHaveBeenCalled();
        expect(map(errors, 'message')).toEqual([
            'Monitoring of reactive tasks is off: the Prometheus client has no Gauge, Histogram, ClusterRegistry (or AggregatorRegistry).aggregate. ' +
                `"monitoring.client" must be the whole module, e.g. require('@prometheus-io/client').`,
        ]);
    });

    it.each(['Registry', 'Registry.merge', 'Counter', 'Gauge', 'Histogram'])('refuses a client without %s', async (part) => {
        const complete = require(OLD_PACKAGE);
        class RegistryWithoutMerge {}
        const client = part === 'Registry.merge' ? { ...complete, Registry: RegistryWithoutMerge } : { ...complete, [part]: undefined };
        const instance = await createInstance({ enabled: true, client });
        await instance.mongodash.startReactiveTasks();

        expect(await instance.mongodash.getPrometheusMetrics()).toBeNull();
        expect(errors).toHaveLength(1);
        expect(errors[0].message).toContain(`the Prometheus client has no ${part === 'Registry' ? 'Registry, Registry.merge' : part}.`);
    });

    it('keeps monitoring off by default', async () => {
        const loadPackage = mockPackagesWithSpy();
        const instance = await createInstance(undefined);
        await runOneTask(instance);

        expect(await instance.mongodash.getPrometheusMetrics()).toBeNull();
        expect(loadPackage).not.toHaveBeenCalled();
        expect(errors).toEqual([]);
        expect(await instance.mongodash.getCollection(globalsCollection).countDocuments({ _id: 'reactive_tasks_metrics_registry' } as Document)).toBe(0);
    });

    it('disables monitoring but keeps running tasks when no package is installed', async () => {
        setInstalledPackages();
        const instance = await createInstance({ enabled: true, scrapeMode: 'local' });
        await runOneTask(instance);

        expect(await instance.mongodash.getPrometheusMetrics()).toBeNull();
        expect(map(errors, 'message')).toEqual([
            'Monitoring of reactive tasks is off: neither "@prometheus-io/client" nor "prom-client" could be loaded. ' +
                'Install one of them or pass it as "monitoring.client".',
        ]);
    });

    it('lets either package merge the returned prom-client registry with an app registry of @prometheus-io/client', async () => {
        const newClient = jest.requireActual(NEW_PACKAGE);
        const oldClient = jest.requireActual(OLD_PACKAGE);
        const instance = await createInstance({ enabled: true, scrapeMode: 'cluster', client: oldClient });
        await runOneTask(instance);
        const taskRegistry = await scrapeProcessedTask(instance);

        const appRegistry = new newClient.Registry();
        new newClient.Counter({ name: 'app_requests_total', help: 'h', registers: [appRegistry] }).inc(3);

        expect(taskRegistry).toBeInstanceOf(oldClient.Registry);
        for (const { Registry } of [newClient, oldClient]) {
            const text = await Registry.merge([appRegistry, taskRegistry]).metrics();
            expect(text).toContain('app_requests_total 3');
            expect(text).toMatch(/reactive_tasks_duration_seconds_count\{.*task_name="packageTask".*\} 1/);
        }
    }, 20000);

    for (const [leaderPackage, followerPackage] of [
        [OLD_PACKAGE, NEW_PACKAGE],
        [NEW_PACKAGE, OLD_PACKAGE],
    ]) {
        it(`aggregates a mixed cluster from both sides (leader ${leaderPackage}, follower ${followerPackage})`, async () => {
            const monitoring = { enabled: true, scrapeMode: 'cluster', pushIntervalMs: 200 } as const;
            const leader = await createInstance(monitoring);
            const follower = await createInstance(monitoring);

            setInstalledPackages(leaderPackage);
            await runOneTask(leader);
            const leaderScheduler = (leader.mongodash as any)._scheduler;
            await waitUntil(() => leaderScheduler.leaderElector.isLeader, { message: 'the first instance is the leader' });

            setInstalledPackages(followerPackage);
            await follower.mongodash.startReactiveTasks();
            const followerScheduler = (follower.mongodash as any)._scheduler;
            expect(followerScheduler.leaderElector.isLeader).toBe(false);

            leaderScheduler.metricsCollector.recordRetry('mixedTask');
            leaderScheduler.metricsCollector.recordTaskExecution('mixedTask', 'success', 20);
            followerScheduler.metricsCollector.recordRetry('mixedTask');
            followerScheduler.metricsCollector.recordRetry('mixedTask');
            followerScheduler.metricsCollector.recordTaskExecution('mixedTask', 'success', 3000);

            setInstalledPackages(OLD_PACKAGE, NEW_PACKAGE);
            for (const [instance, packageName] of [
                [leader, leaderPackage],
                [follower, followerPackage],
            ] as const) {
                const registry = await waitUntil(
                    async () => {
                        const scraped = await instance.mongodash.getPrometheusMetrics();
                        const text = (await scraped?.metrics()) ?? '';
                        return text.includes('reactive_tasks_retries_total{task_name="mixedTask"} 3') && text.includes('status="completed"') ? scraped : null;
                    },
                    { message: `${packageName} aggregated both instances` },
                );
                expect(registry).toBeInstanceOf(require(packageName).Registry);

                const json = await registry.getMetricsAsJSON();
                const bucket = (le: number | string) =>
                    getMetricValue(getMetric(json, 'reactive_tasks_duration_seconds'), { task_name: 'mixedTask', le } as Record<string, string>).value;
                expect([bucket(0.01), bucket(0.025), bucket(2.5), bucket(5), bucket('+Inf')]).toEqual([0, 1, 1, 2, 2]);
                expect(getMetricValue(getMetric(json, 'reactive_tasks_queue_depth'), { task_name: 'packageTask', status: 'completed' }).value).toBe(1);
                expect(getMetricValue(getMetric(json, 'reactive_tasks_leader_elections_total'), {}).value).toBe(1);
            }
            expect(errors).toEqual([]);
        }, 30000);
    }
});
