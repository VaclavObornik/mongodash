import { omit, set, sortBy } from 'lodash';
import { MetricValue, NewCounts, Save, splitTotals, toMetricValues, Totals } from '../../src/reactiveTasks/clusterTotals';

const RETRIES = 'retries_total';
const DURATION = 'duration_seconds';

describe.each(['prom-client', '@prometheus-io/client'])('totals of the metrics of %s', (packageName) => {
    const { Counter, Histogram, Registry } = require(packageName);
    let registry: any;
    let retries: any;
    let duration: any;
    let newCounts: NewCounts;

    beforeEach(() => {
        registry = new Registry();
        retries = new Counter({ name: RETRIES, help: 'h', labelNames: ['task_name'], registers: [registry] });
        duration = new Histogram({ name: DURATION, help: 'h', labelNames: ['task_name', 'status'], registers: [registry] });
        newCounts = new NewCounts();
    });

    const take = async () => newCounts.take(await registry.getMetricsAsJSON());

    /** Creates new fields in the order of their names, as MongoDB does. */
    function store(...saves: (Save | null)[]): Totals {
        const document: { totals?: Totals } = {};
        for (const [path, value] of saves.flatMap((save) => Object.entries(save!.increments)).sort()) {
            const fields = path.split('.');
            expect(fields).toHaveLength(3);
            set(document, fields, value);
        }
        return document.totals!;
    }

    it.each(['orders', 'orders.sync', '$orders', '.', '$[]', 'a"b\\', 'žluť', ''])('keep the values of the task %j', async (task) => {
        retries.inc({ task_name: task }, 3);
        duration.observe({ task_name: task, status: 'failed' }, 0.03);
        duration.observe({ task_name: task, status: 'failed' }, 20);

        const totals = store(await take());

        const json: { name: string; values: MetricValue[] }[] = await registry.getMetricsAsJSON();
        for (const { name, values } of json) {
            const expected = values.map((value) => omit(value, 'exemplar'));
            expect(sortBy(toMetricValues(totals, name), 'metricName')).toEqual(sortBy(expected, 'metricName'));
        }
    });

    it('get only what was counted since the last save', async () => {
        retries.inc({ task_name: 'a' }, 3);
        retries.inc({ task_name: 'b' }, 1);
        const first = await take();
        expect(await take()).toBeNull();

        retries.inc({ task_name: 'a' }, 2);
        const second = await take();

        expect(toMetricValues(store(second), RETRIES)).toEqual([{ value: 2, labels: { task_name: 'a' } }]);
        expect(second!.id).not.toBe(first!.id);
    });

    it('get a counter also before it counts, so that Prometheus sees its first step', async () => {
        new Counter({ name: 'errors_total', help: 'h', registers: [registry] });

        expect(toMetricValues(store(await take()), 'errors_total')).toEqual([{ value: 0, labels: {} }]);
    });
});

describe('splitTotals', () => {
    const readable = {
        '["runs_seconds",{"task_name":"a"}]': { '"0\\u002e5"': 1, '"+Inf"': 2, '"_sum"': 3.5, '"_count"': 2 },
        '["errors_total",{}]': { '""': 0 },
    };

    it.each<[string, unknown]>([
        ['damaged', { '""': 1 }],
        ['"errors_total"', { '""': 1 }],
        ['[5,{}]', { '""': 1 }],
        ['["errors_total"]', { '""': 1 }],
        ['["errors_total",{"a":"b"}]', 1],
        ['["errors_total",{"a":"b"}]', [1]],
        ['["errors_total",{"a":"b"}]', { damaged: 1 }],
        ['["errors_total",{"a":"b"}]', { '"damaged"': 1 }],
        ['["errors_total",{"a":"b"}]', { null: 1 }],
        ['["errors_total",{"a":"b"}]', { '""': NaN }],
        ['["errors_total",{"a":"b"}]', { '""': '1' }],
    ])('leaves out %s: %j', (key, value) => {
        expect(splitTotals({ ...readable, [key]: value })).toEqual({ totals: readable, damaged: [{ path: `totals.${key}`, value }] });
    });

    it.each<unknown>([null, 5, [], 'text'])('reads %j as damaged totals', (stored) => {
        expect(splitTotals(stored)).toEqual({ totals: {}, damaged: [{ path: 'totals', value: stored }] });
    });

    it('reads a document without totals', () => {
        expect(splitTotals(undefined)).toEqual({ totals: {}, damaged: [] });
    });
});
