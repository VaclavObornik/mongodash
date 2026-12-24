import { randomInt } from 'crypto';
import { isPlainObject } from '../unknownValues';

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

const OTHER_PARTS = ['', '_sum', '_count', '+Inf'];

function isSeries(key: string, parts: unknown): parts is Totals[string] {
    const isPart = (part: unknown) => typeof part === 'string' && (OTHER_PARTS.includes(part) || Number.isFinite(Number(part)));
    try {
        const [name, labels] = JSON.parse(key);
        const isNamed = typeof name === 'string' && isPlainObject(labels) && isPlainObject(parts);
        return isNamed && Object.entries(parts as object).every(([part, value]) => isPart(JSON.parse(part)) && Number.isFinite(value));
    } catch {
        return false;
    }
}

/** A part of the document that is not in the form of `Totals`. */
export type DamagedPart = { path: string; value: unknown };

/** One damaged series must not hide the others. */
export function splitTotals(stored: unknown): { totals: Totals; damaged: DamagedPart[] } {
    if (stored === undefined) return { totals: {}, damaged: [] };
    if (!isPlainObject(stored)) return { totals: {}, damaged: [{ path: 'totals', value: stored }] };

    const totals: Totals = {};
    const damaged: DamagedPart[] = [];
    for (const [key, value] of Object.entries(stored as object)) {
        if (isSeries(key, value)) totals[key] = value;
        else damaged.push({ path: `totals.${key}`, value });
    }
    return { totals, damaged };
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
        const buckets = values.filter(({ labels: { le } }) => typeof le === 'number').sort((a, b) => Number(a.labels.le) - Number(b.labels.le));
        return [...buckets, ...values.filter(({ labels: { le } }) => le === '+Inf'), ...values.filter(({ labels: { le } }) => le === undefined)];
    });
}
