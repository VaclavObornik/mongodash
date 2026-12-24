import { randomInt } from 'crypto';
import { sortBy } from 'lodash';

/** The values of `Registry.getMetricsAsJSON()`. A histogram has a `metricName` for each of them. */
export type MetricValue = { value: number; labels: Partial<Record<string, string | number>>; metricName?: string };

/**
 * What all instances have counted together, as it is stored. The outer keys are `[metric name, labels]`.
 * The inner ones are the buckets of a histogram, its `_sum` and `_count`, or an empty text for the value of a counter.
 */
export type Totals = Record<string, Record<string, number>>;

/** What one instance adds to the totals. By the id, the database knows a save that is sent again. */
export type Save = { id: number; increments: Record<string, number> };

/** JSON text without a dot, which would divide the path of an update. `JSON.parse()` reads it back. */
const toField = (value: unknown): string => JSON.stringify(value).replace(/\./g, '\\u002e');

/** Finds out what a registry has counted since the last save. */
export class NewCounts {
    private readonly taken = new Map<string, number>();

    public take(metrics: { name: string; values: MetricValue[] }[]): Save | null {
        const increments: Save['increments'] = {};
        for (const { name, values } of metrics) {
            for (const { value, metricName = name, labels } of values) {
                const { le, ...seriesLabels } = labels;
                const part = String(le ?? metricName.slice(name.length));
                const path = `totals.${toField([name, seriesLabels])}.${toField(part)}`;
                const taken = this.taken.get(path);
                if (value === taken) continue;

                increments[path] = value - (taken ?? 0);
                this.taken.set(path, value);
            }
        }
        return Object.keys(increments).length > 0 ? { id: randomInt(2 ** 47), increments } : null;
    }
}

export function toMetricValues(totals: Totals, metric: string): MetricValue[] {
    return Object.entries(totals).flatMap(([series, parts]) => {
        const [name, labels] = JSON.parse(series);
        if (name !== metric) return [];

        const values = Object.entries(parts).map(([key, value]): MetricValue => {
            const part = JSON.parse(key);
            if (part === '') return { value, labels };
            if (part === '_sum' || part === '_count') return { value, labels, metricName: name + part };
            return { value, labels: { le: part === '+Inf' ? part : Number(part), ...labels }, metricName: `${name}_bucket` };
        });
        // The text format wants the buckets in the order of their size.
        return sortBy(values, ({ labels: { le } }) => (le === '+Inf' ? Infinity : le));
    });
}
