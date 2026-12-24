import { Long } from 'mongodb';
import { toMetricValues } from '../../src/reactiveTasks/clusterTotals';
import { MetricsCollector } from '../../src/reactiveTasks/MetricsCollector';
import { ReactiveTaskSchedulerOptions } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';
import { getMetric } from '../testHelpersReactive';

const REGISTRY_DOC_ID = 'reactive_tasks_metrics_registry';
const RETRIES = 'reactive_tasks_retries_total';

describe('Metrics of several instances', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let collectors: MetricsCollector[];
    let errors: Error[];

    beforeEach(async () => {
        collectors = [];
        errors = [];
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false });
    });

    afterEach(async () => {
        await Promise.all(collectors.map((collector) => collector.stop()));
        await instance.cleanUpInstance();
    });

    const globals = () => instance.mongodash.getCollection<any>('_mongodash_globals');
    const getStored = () => globals().findOne({ _id: REGISTRY_DOC_ID });

    type Options = Partial<ReactiveTaskSchedulerOptions['monitoring']> & { isLeader?: boolean; collection?: any; repositories?: object[] };

    function startCollector(id: string, options: Options = {}): MetricsCollector {
        const { isLeader = false, collection = globals(), repositories = [], ...monitoring } = options;
        const registry: any = { getAllEntries: () => repositories.map((repository) => ({ repository })) };
        const leaderElector: any = { isLeader };
        const collector = new MetricsCollector(id, registry, collection, leaderElector, { enabled: true, ...monitoring }, (error) => errors.push(error));
        collectors.push(collector);
        collector.start();
        return collector;
    }

    function recordRetries(collector: MetricsCollector, times: number): void {
        for (let i = 0; i < times; i++) collector.recordRetry('t');
    }

    describe('saved totals', () => {
        async function readTotal(): Promise<number | undefined> {
            return toMetricValues((await getStored())?.totals ?? {}, RETRIES)[0]?.value;
        }

        it('contain the counts of all instances, also when these start at the same time', async () => {
            for (let i = 0; i < 10; i++) {
                recordRetries(startCollector(`pod-${i}`), 1);
            }

            await Promise.all(collectors.map((collector) => collector.stop()));

            expect(await readTotal()).toBe(10);
            expect(errors).toEqual([]);
        });

        it.each([
            ['written, but its reply was lost', true],
            ['not written', false],
        ])('contain each count once when a save was %s', async (_name, isWritten) => {
            const collector = startCollector('a', { pushIntervalMs: 20 });
            await waitUntil(async () => (await getStored())?.totals);
            const { bulkWrite } = globals();
            globals().bulkWrite = async (...args: any[]) => {
                globals().bulkWrite = bulkWrite;
                if (isWritten) await bulkWrite.apply(globals(), args as any);
                throw new Error('connection lost');
            };

            recordRetries(collector, 5);
            await waitUntil(() => errors.length > 0);
            recordRetries(collector, 1);
            await collector.stop();

            expect(await readTotal()).toBe(6);
            expect(errors.map(({ message }) => message)).toEqual(['connection lost']);
        });

        it.each([
            ['answers a scrape', (leader: MetricsCollector) => leader.getPrometheusMetrics()],
            ['stops', (leader: MetricsCollector) => leader.stop()],
        ])('contain the newest counts of a leader that %s while it reads the queue', async (_name, act) => {
            const getStatistics = jest.fn(() => new Promise(() => undefined));
            const leader = startCollector('a', { isLeader: true, repositories: [{ getStatistics }] });
            await waitUntil(() => getStatistics.mock.calls.length > 0);
            recordRetries(leader, 5);

            void act(leader);

            await waitUntil(async () => (await readTotal()) === 5);
        });

        it('do not keep the leader from saving the queue when they cannot be saved', async () => {
            globals().bulkWrite = () => Promise.reject(new Error('the document is too large'));

            startCollector('a', { isLeader: true });

            await waitUntil(async () => (await getStored())?.globalStats);
            expect(errors.map(({ message }) => message)).toEqual(['the document is too large']);
        });

        it('remember only the last saves', async () => {
            await globals().insertOne({ _id: REGISTRY_DOC_ID, saves: Array.from({ length: 200 }, (_, i) => -i) });

            await startCollector('a').stop();

            const { saves } = await getStored();
            expect(saves).toHaveLength(200);
            expect(saves[0]).toBe(-1);
        });
    });

    describe('scrapes', () => {
        const getRegistry = async (collector: MetricsCollector): Promise<any> => collector.getPrometheusMetrics();

        async function scrape(collector: MetricsCollector): Promise<number | undefined> {
            const registry = await getRegistry(collector);
            return getMetric(await registry.getMetricsAsJSON(), RETRIES).values[0]?.value;
        }

        it('never show less than the scrape before, whichever instance answers', async () => {
            const [a, b] = [startCollector('a', { isLeader: true }), startCollector('b')];
            await Promise.all([a, b].map(scrape));
            const totals: (number | undefined)[] = [];

            for (const answering of [a, b, a, b]) {
                recordRetries(a, 5);
                recordRetries(b, 3);
                totals.push(await scrape(answering));
            }

            expect(totals).toEqual([5, 11, 21, 27]);
        });

        it('show the newest counts of the instance that answers, also when they come at the same time', async () => {
            const collector = startCollector('a');

            for (const total of [1, 2]) {
                recordRetries(collector, 1);
                expect(await Promise.all([scrape(collector), scrape(collector), scrape(collector)])).toEqual([total, total, total]);
            }
        });

        it('contain the counts of a stopped instance, whichever instance answers', async () => {
            const [a, b] = [startCollector('a'), startCollector('b')];
            recordRetries(a, 5);
            recordRetries(b, 3);

            await b.stop();

            expect([await scrape(a), await scrape(b)]).toEqual([8, 8]);
        });

        it('contain the counts of stopped instances for ever', async () => {
            const pushIntervalMs = 20;
            const [leader, b, c] = ['a', 'b', 'c'].map((id) => startCollector(id, { isLeader: id === 'a', pushIntervalMs }));
            recordRetries(b, 5);
            recordRetries(c, 3);
            await Promise.all([b.stop(), c.stop()]);
            const stoppedAt = Date.now();

            await waitUntil(() => Date.now() - stoppedAt > 21 * pushIntervalMs);

            expect(await scrape(leader)).toBe(8);
        });

        it('have no values when the database cannot be read, instead of a part of them', async () => {
            const collector = startCollector('a');
            recordRetries(collector, 5);
            const { findOne } = globals();
            globals().findOne = async () => {
                globals().findOne = findOne;
                throw new Error('no primary');
            };

            const registry = await getRegistry(collector);

            expect(await registry.getMetricsAsJSON()).toEqual([]);
            expect(registry.contentType).toContain('text/plain');
            expect(errors.map(({ message }) => message)).toEqual(['no primary']);
            expect(await scrape(collector)).toBe(5);
        });

        describe('with a damaged total', () => {
            const pathOf = (task: string) => `totals.${JSON.stringify([RETRIES, { task_name: task }])}`;
            const damage = (path: string, value: unknown) => globals().updateOne({ _id: REGISTRY_DOC_ID }, { $set: { [path]: value } }, { upsert: true });
            const reportOf = (path: string) => `Damaged metrics in '${REGISTRY_DOC_ID}' do not count, and the next save tries to remove them: ${path}`;

            it.each<[string, unknown]>([
                ['totals.damaged', 1],
                [pathOf('other'), null],
                [pathOf('other'), { '""': 'many' }],
            ])('leave out %s: %j, report it once and remove it with the next save', async (path, value) => {
                const collector = startCollector('a');
                recordRetries(collector, 5);
                await scrape(collector);
                const { totals } = await getStored();
                await damage(path, value);

                expect([await scrape(collector), await scrape(collector)]).toEqual([5, 5]);

                expect(errors.map(({ message }) => message)).toEqual([reportOf(path)]);
                expect((await getStored()).totals).toEqual(totals);
            });

            it('leave out the names that an update cannot use', async () => {
                await damage('totals', { 'a.b': 1, '$[]': 1 });
                const collector = startCollector('a');
                recordRetries(collector, 5);

                expect([await scrape(collector), await scrape(collector)]).toEqual([5, 5]);
                expect(errors.map(({ message }) => message)).toEqual([reportOf('totals.a.b, totals.$[]')]);
            });

            it.each([
                ['totals', null],
                [pathOf('t'), 'text'],
            ])('count again when MongoDB refused the saves because of %s: %j', async (path, value) => {
                const [a, b] = [startCollector('a'), startCollector('b')];
                await Promise.all([a, b].map(scrape));
                await damage(path, value);
                recordRetries(a, 2);
                await Promise.all([a, b].map(scrape));

                expect([await scrape(a), await scrape(b)]).toEqual([2, 2]);
            });
        });

        it('have the saved totals when a save gets no answer', async () => {
            const collector = startCollector('a');
            recordRetries(collector, 5);
            await scrape(collector);
            globals().bulkWrite = () => new Promise(() => undefined);
            recordRetries(collector, 1);

            expect(await scrape(collector)).toBe(5);
        });

        it.each([
            [1, 'show', [10]],
            [3, 'do not show', []],
        ])('%s intervals after the last push of a leader %s its queue', async (intervals, _name, expected) => {
            const queue = { name: 'reactive_tasks_queue_depth', help: 'help', type: 'gauge', aggregator: 'sum', values: [{ value: 10, labels: {} }] };
            const globalStats = { updatedAt: new Date(Date.now() - intervals * 60_000), leaderId: 'gone', metrics: [queue] };
            await globals().insertOne({ _id: REGISTRY_DOC_ID, globalStats });

            const metrics = await (await getRegistry(startCollector('a'))).getMetricsAsJSON();

            const shown = metrics.filter(({ name }: any) => name === queue.name).flatMap(({ values }: any) => values.map(({ value }: any) => value));
            expect(shown).toEqual(expected);
        });

        it('read the totals from the primary, because an older state would look like a restart of the counters', async () => {
            const options = { readPreference: 'secondary' } as const;
            const collection = instance.mongodash.getMongoClient().db().collection('_mongodash_globals', options);
            const collector = startCollector('a', { collection, ...options });
            recordRetries(collector, 5);

            expect(await scrape(collector)).toBe(5);
        });

        it.each([{ promoteValues: false }, { promoteLongs: false }])('add up large numbers with the client options %j', async (clientOptions) => {
            await instance.cleanUpInstance();
            instance = getNewInstance();
            await instance.initInstance({ runCronTasks: false, clientOptions });
            const collector = startCollector('a');
            collector.recordTaskExecution('t', 'success', 1);
            await scrape(collector);
            const { totals } = await getStored();
            const count = Object.keys(totals).find((series) => series.includes('duration'));
            await globals().updateOne({ _id: REGISTRY_DOC_ID }, { $inc: { [`totals.${count}."_count"`]: Long.fromNumber(2 ** 31) } });

            const registry = await getRegistry(collector);

            expect(await registry.metrics()).toContain(`reactive_tasks_duration_seconds_count{task_name="t",status="success"} ${2 ** 31 + 1}`);
        });

        it('write nothing when nothing was counted', async () => {
            const [a, b] = [startCollector('a'), startCollector('b')];
            await scrape(a);
            await scrape(b);
            const { saves } = await getStored();

            await scrape(a);
            await scrape(b);

            expect((await getStored()).saves).toEqual(saves);
        });
    });
});
