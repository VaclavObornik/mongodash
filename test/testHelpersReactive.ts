import { find } from 'lodash';
import { Collection, Document, ObjectId } from 'mongodb';
import { connect } from 'net';
import { MetricObjectWithValues, MetricValue } from 'prom-client';
import * as Mongodash from '../src';
import { deserialize, serialize } from '../src/mongoCompatibility';
import { waitUntil } from './testHelpers';

const { getConnectionString } = require('../tools/testingDatabase');

/**
 * Interface for the Globals Registry Document used in monitoring tests.
 */
export interface GlobalsRegistryDoc extends Document {
    _id: string;
    instances: Array<{
        id: string;
        lastSeen: Date | string;
        metrics: MetricObjectWithValues<MetricValue<string>>[];
    }>;
    totals?: Record<string, Record<string, number>>;
    globalStats?: {
        updatedAt: Date | string;
        leaderId: string;
        metrics: MetricObjectWithValues<MetricValue<string>>[];
    };
}

/** Stores every `#` as a byte that UTF-8 does not allow. The driver cannot send it. */
export async function insertInvalidText(source: Collection<any>, document: Document): Promise<void> {
    const { hostname, port } = new URL(getConnectionString());
    const command = Buffer.from(serialize({ insert: source.collectionName, documents: [document], $db: source.dbName }));
    const bytes = command.map((byte) => (byte === '#'.charCodeAt(0) ? 0xc8 : byte));
    const header = Buffer.alloc(21);
    [21 + bytes.length, 1, 0, 2013].forEach((value, index) => header.writeInt32LE(value, 4 * index));
    const socket = connect(Number(port || 27017), hostname);
    socket.write(Buffer.concat([header, bytes]));
    const reply = await new Promise<Buffer>((resolve, reject) => socket.once('data', resolve).once('error', reject));
    socket.destroy();
    expect(deserialize(reply.subarray(21))).toMatchObject({ n: 1, ok: 1 });
}

/** `replace` gets every write to a task record, except the claims. Those are the calls of findOneAndUpdate() without a projection. */
export function interceptWrites(records: Collection<any>, replace: (write: () => Promise<any>) => Promise<any>): void {
    for (const method of ['updateOne', 'findOneAndUpdate'] as const) {
        const original = records[method].bind(records) as (...args: any[]) => Promise<any>;
        jest.spyOn(records, method).mockImplementation((async (...args: any[]) => {
            const isClaim = method === 'findOneAndUpdate' && !args[2].projection;
            return isClaim ? original(...args) : replace(() => original(...args));
        }) as any);
    }
}

/** Tells the update that numbers a run of the leader election from the election itself. */
export const isLeaderRunNumbering = (update: unknown): boolean => JSON.stringify(update).includes('leaderRunCounter');

/**
 * Lets a test prove that a change did NOT cause something, without waiting for a fixed time.
 * Create the probe before `startReactiveTasks()`. It registers one more task, on its own collection.
 */
export async function createPlanningProbe(mongodash: typeof Mongodash) {
    const source = mongodash.getCollection<{ _id: ObjectId }>('planningProbe');
    const tasks = mongodash.getCollection('planningProbe_tasks');
    await mongodash.reactiveTask({ collection: source, task: 'planningProbe', debounce: 0, handler: async () => {} });
    const { waitUntilReactiveTasksIdle } = require('../src/testing');

    /** Resolves when the planner has processed every change made before the call. */
    async function waitUntilPlanned(): Promise<void> {
        const _id = new ObjectId();
        await source.insertOne({ _id });
        // The change stream is ordered, so all earlier changes are in the same or in an earlier flush.
        await waitUntil(() => tasks.findOne({ sourceDocId: _id }), { message: 'the probe was planned' });
        await waitUntil(() => mongodash._scheduler.taskPlannerInstance!.isEmpty, { intervalMs: 10, message: 'the flush is over' });
    }

    /** As `waitUntilPlanned()`, and also no planned task is waiting or running any more. */
    async function waitUntilSettled(): Promise<void> {
        await waitUntilPlanned();
        await waitUntilReactiveTasksIdle({ stabilityDurationMs: 0 });
    }

    return { waitUntilPlanned, waitUntilSettled };
}

/** Only a scan sorts the documents of the source collection. */
export const isScan = (pipeline: Document[] = []): boolean => pipeline.some((stage) => stage.$sort);

/** @param infos The messages that `onInfo` got since the start. */
export const waitForScan = (infos: string[]) =>
    waitUntil(() => infos.includes('Reconciliation complete.'), { timeoutMs: 30_000, message: 'the scan is complete' });

/**
 * Finds a metric by name from the JSON array returned by registry.getMetricsAsJSON()
 */
export function getMetric(metrics: MetricObjectWithValues<MetricValue<string>>[], name: string): MetricObjectWithValues<MetricValue<string>> {
    const metric = find(metrics, { name });
    if (!metric) {
        throw new Error(`Metric '${name}' not found in registry`);
    }
    return metric;
}

/**
 * Finds a specific value entry within a metric by matching labels.
 */
export function getMetricValue(
    metric: MetricObjectWithValues<MetricValue<string>>,
    labels: Record<string, string>,
    throwIfMissing: false,
): MetricValue<string> | undefined;
export function getMetricValue(metric: MetricObjectWithValues<MetricValue<string>>, labels: Record<string, string>, throwIfMissing?: true): MetricValue<string>;
export function getMetricValue(
    metric: MetricObjectWithValues<MetricValue<string>>,
    labels: Record<string, string>,
    throwIfMissing = true,
): MetricValue<string> | undefined {
    const val = find(metric.values, (v) => {
        // v is MetricValue<string>
        if (!v.labels) return false;
        for (const [key, value] of Object.entries(labels)) {
            if (v.labels[key] !== value) return false;
        }
        return true;
    });

    if (!val) {
        if (throwIfMissing) {
            throw new Error(`Metric value for '${metric.name}' not found with labels: ${JSON.stringify(labels)}`);
        }
        return undefined;
    }
    return val;
}

/**
 * Helper to assert a metric value exists and (optionally) equals a number.
 * Note: prom-client may return values as numbers or strings depending on configuration,
 * but typical usage here expects numbers.
 */
export function assertMetricValue(
    metrics: MetricObjectWithValues<MetricValue<string>>[],
    name: string,
    labels: Record<string, string>,
    expectedValue?: number,
): void {
    const metric = getMetric(metrics, name);
    const val = getMetricValue(metric, labels);

    if (expectedValue !== undefined) {
        // value in MetricValue is strictly typed as number in newer prom-client
        expect(val.value).toBe(expectedValue);
    }
}
