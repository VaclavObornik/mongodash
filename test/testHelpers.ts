import * as _debug from 'debug';
import { noop } from 'lodash';
import { Collection } from 'mongodb';
import { Registry } from 'prom-client';
import * as Mongodash from '../src';
import { InitOptions, OnError, PrometheusRegistry } from '../src';
const { getConnectionString, cleanTestingDatabases } = require('../tools/testingDatabase');

const debug = _debug('mongodash:testHelpers');

type MongodashWithPromClient = Omit<typeof Mongodash, 'getPrometheusMetrics'> & {
    getPrometheusMetrics<TRegistry extends PrometheusRegistry = Registry>(): Promise<TRegistry | null>;
};

const gates = new Set<{ open: () => void }>();

/**
 * Holds code at `await gate.pass()` until the test calls `open()` or `fail()`. `reached` resolves when the code gets there.
 * `cleanUpInstance()` opens every gate, because the stop waits for what a failed test still holds.
 */
export function createGate() {
    let markReached!: () => void;
    let open!: () => void;
    let fail!: (error: Error) => void;
    const reached = new Promise<void>((resolve) => (markReached = resolve));
    const opened = new Promise<void>((resolve, reject) => {
        open = resolve;
        fail = reject;
    });
    opened.catch(noop);
    const pass = async () => {
        markReached();
        await opened;
    };
    const gate = { reached, open, fail, pass };
    gates.add(gate);
    return gate;
}

export function getNewInstance() {
    debug('getNewInstance');
    jest.resetModules();
    const mongodash = require('../src');

    const unexpectedErrors: Error[] = [];
    let _onError: OnError = (error) => unexpectedErrors.push(error);

    function setOnError(onError: OnError): void {
        _onError = onError;
    }

    const collectionCalls: { [key: string]: number } = {};

    const usedCollections: { [key: string]: Collection } = {};

    const initInstance = async (initOptions: Partial<InitOptions> = {}, { keepDatabase = false } = {}) => {
        debug('initInstance');
        if (!keepDatabase) {
            await cleanTestingDatabases();
        }

        try {
            await mongodash.init({
                uri: getConnectionString(),

                onError: (error: Error) => _onError(error),

                // will serve single instances of collections during the tests so we can get
                // the same instances in test and manipulate with them using sinon
                collectionFactory: (name: string) => {
                    if (!(name in usedCollections)) {
                        usedCollections[name] = mongodash.getCollection(name);
                    }
                    collectionCalls[name] = (collectionCalls[name] || 0) + 1;
                    return usedCollections[name];
                },

                ...initOptions,
            });
            debug('initInstance done');
        } catch (e) {
            console.error('initInstance failed:', e);
            throw e;
        }
    };
    /** Rejects with the first error that reached the default onError. A test that expects errors calls `setOnError()`. */
    const cleanUpInstance = async () => {
        debug('cleanUpInstance');
        gates.forEach((gate) => gate.open());
        gates.clear();

        let client;
        try {
            client = mongodash.getMongoClient();
        } catch {
            return; // init() was not called
        }
        try {
            await mongodash.stopCronTasks();
            await mongodash.stopReactiveTasks();
        } finally {
            await client.close();
        }
        if (unexpectedErrors.length > 0) {
            throw unexpectedErrors[0];
        }
    };

    return {
        cleanUpInstance,
        setOnError,
        collectionCalls,
        mongodash: mongodash as MongodashWithPromClient,
        initInstance,
    };
}

export async function wait(milliseconds: number): Promise<void> {
    await new Promise<void>((resolve) => {
        setTimeout(resolve, milliseconds);
    });
}

/**
 * Waits until a predicate returns true or timeout expires.
 * Uses polling with configurable interval.
 *
 * @param predicate - Function that returns true when condition is met (can be async).
 * @param options - Configuration options.
 * @returns The value that satisfied the predicate.
 * @throws Error if timeout expires before predicate returns true.
 *
 * @example
 * // Wait for a task to complete
 * await waitUntil(async () => {
 *   const task = await collection.findOne({ _id: taskId });
 *   return task?.status === 'completed';
 * });
 */
export async function waitUntil<T>(
    predicate: () => T | Promise<T>,
    options: { timeoutMs?: number; intervalMs?: number; message?: string } = {},
): Promise<Exclude<T, false | null | undefined>> {
    const { timeoutMs = 5000, intervalMs = 100, message = 'Condition not met' } = options;
    const startTime = Date.now();

    for (;;) {
        const result = await predicate();
        if (result) {
            return result as Exclude<T, false | null | undefined>;
        }
        // Checked after the predicate, so a pause of the whole process cannot skip the last check.
        if (Date.now() - startTime >= timeoutMs) {
            throw new Error(`waitUntil timeout (${timeoutMs}ms): ${message}`);
        }
        await wait(intervalMs);
    }
}

export type Instance = ReturnType<typeof getNewInstance>;

/** A stub that also calls `originalFunction`. A call that nobody waits for yet is kept for the next `waitForNextCall()`. */
export function createReusableWaitableStub(originalFunction = noop, defaultTimeoutMs = 5000) {
    const keptCalls: any[][] = [];
    const waiters: ((args: any[]) => void)[] = [];

    const stub = require('sinon').stub();
    stub.callsFake(function (this: any, ...args: any[]) {
        const waiter = waiters.shift();
        if (waiter) {
            waiter(args);
        } else {
            keptCalls.push(args);
        }
        return originalFunction.apply(this, args);
    });

    const waitForNextCall = async (timeoutMs = defaultTimeoutMs): Promise<any[]> => {
        const keptCall = keptCalls.shift();
        if (keptCall) {
            return keptCall;
        }
        return new Promise((resolve, reject) => {
            const waiter = (args: any[]) => {
                clearTimeout(timer);
                resolve(args);
            };
            const timer = setTimeout(() => {
                waiters.splice(waiters.indexOf(waiter), 1);
                reject(new Error(`Timeout ${timeoutMs}ms expired while waiting for next call.`));
            }, timeoutMs);
            waiters.push(waiter);
        });
    };

    return { stub, waitForNextCall };
}
