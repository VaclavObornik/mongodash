import type { CronExpressionOptions } from 'cron-parser';
import type { Collection, MongoClient } from 'mongodb';
import { inspect } from 'util';
import type { InitOptions } from '.';
import { createCronFunction, createIntervalFunction, isTooLongForDate } from './parseInterval';
import { readNumber } from './readNumber';
import { findUnknownOptions } from './unknownValues';
import { withContext } from './withContext';

type KeyOfUnion<T> = T extends unknown ? keyof T : never;
type MonitoringOptions = NonNullable<InitOptions['monitoring']>;

/** `read` gives the value to use, or undefined for a value that can never work. It never gets null or undefined: they mean "not given". */
type Rule = { mustBe: string; read: (value: never) => unknown };
type Rules<TName extends PropertyKey> = Record<TName, Rule>;

const rule = (mustBe: string, read: Rule['read']): Rule => ({ mustBe, read });
const valueIf = <T>(mustBe: string, fits: (value: T) => boolean) => rule(mustBe, (value: T) => (fits(value) ? value : undefined));
const numberIf = (mustBe: string, fits: (value: number) => boolean) =>
    rule(mustBe, (value: unknown) => {
        const number = readNumber(value);
        return fits(number) ? number : undefined;
    });

const ANYTHING = valueIf('anything', () => true);
const FUNCTION = valueIf('a function', (value) => typeof value === 'function');
// 0, 1 and '' mean what they look like, but the text 'false' would count as true.
const FLAG = valueIf('true or false', (value) => typeof value !== 'string' || value === '');

// Records, so that a new option does not compile until it is listed here.
const CRON_EXPRESSION_OPTIONS: Rules<keyof CronExpressionOptions> = {
    currentDate: ANYTHING,
    startDate: ANYTHING,
    endDate: valueIf('left out, because it is not supported yet', () => false),
    tz: valueIf("a time zone such as 'Europe/Prague'", isTimeZone),
    expression: ANYTHING,
    hashSeed: ANYTHING,
    strict: ANYTHING,
};

const READ_PREFERENCES = ['primary', 'primaryPreferred', 'secondary', 'secondaryPreferred', 'nearest'];

const MONITORING_OPTIONS: Rules<keyof MonitoringOptions> = {
    enabled: FLAG,
    client: ANYTHING,
    pushIntervalMs: numberIf(
        `a number of milliseconds from 1 to 2147483647 (an instance that should not save its metrics needs scrapeMode: 'local')`,
        (ms) => ms >= 1 && ms < 2 ** 31,
    ),
    scrapeMode: valueIf("'cluster' or 'local'", (value: string) => ['cluster', 'local'].includes(value)),
    readPreference: valueIf(`one of ${READ_PREFERENCES.join(', ')}`, (value: string & { mode?: string }) => READ_PREFERENCES.includes(value.mode ?? value)),
};

const INIT_OPTIONS: Rules<KeyOfUnion<InitOptions>> = {
    uri: valueIf('a connection string', (value) => typeof value === 'string'),
    mongoClient: valueIf('a MongoClient of the driver', (value: Partial<MongoClient>) => typeof value.db === 'function'),
    clientOptions: valueIf('an object', (value) => typeof value === 'object'),
    onError: FUNCTION,
    onInfo: FUNCTION,
    taskCaller: FUNCTION,
    globalsCollection: valueIf('a collection name or a Collection', (value: Partial<Collection>) => typeof (value.collectionName ?? value) === 'string'),
    collectionFactory: FUNCTION,
    runCronTasks: FLAG,
    cronTaskConcurrency: numberIf(
        'a number from 1 up (an instance that should run no cron tasks needs runCronTasks: false)',
        (value) => value > 0 && value < Infinity,
    ),
    cronExpressionParserOptions: rule('an object', (value: unknown) => readGroup('cronExpressionParserOptions', value, CRON_EXPRESSION_OPTIONS)),
    cronTaskCaller: FUNCTION,
    cronTaskFilter: FUNCTION,
    instanceId: rule('a text, for example id.toHexString()', readInstanceId),
    reactiveTaskConcurrency: numberIf('a number from 0 up', (value) => value >= 0 && value < Infinity),
    reactiveTaskCaller: FUNCTION,
    reactiveTaskFilter: FUNCTION,
    monitoring: rule('an object such as { enabled: true }', readMonitoring),
    reactiveTaskCleanupInterval: rule('an interval', readCleanupInterval),
    visibilityTimeoutMs: numberIf('a positive, finite number of milliseconds, for example 60000', (ms) => ms > 0 && !isTooLongForDate(ms)),
};

/** Runs before init() has any effect, so that init() can be called again after a mistake. */
export function readInitOptions(options: InitOptions): InitOptions {
    if (typeof options !== 'object' || options === null) {
        throw new Error(`init(): the options must be an object such as { uri: 'mongodb://localhost:27017/app' }.`);
    }
    return readOptions(options, INIT_OPTIONS) as InitOptions;
}

const OPTIONS_WITH_PASSWORDS = ['uri', 'mongoClient', 'clientOptions'];

function readOptions(options: object, rules: Record<string, Rule>, prefix = ''): object {
    const unknownOptions = findUnknownOptions(options, rules, prefix);
    if (unknownOptions.length > 0) {
        const hint = prefix ? '' : ` Options of the MongoDB driver belong in 'clientOptions'.`;
        throw new Error(`init(): unknown options: ${unknownOptions.join(', ')}.${hint}`);
    }
    const given: Record<string, unknown> = {};
    for (const [name, { mustBe, read }] of Object.entries(rules)) {
        const value = (options as Record<string, unknown>)[name];
        if (value === undefined || value === null) continue;
        given[name] = read(value as never);
        if (given[name] === undefined) {
            const shown = OPTIONS_WITH_PASSWORDS.includes(name) ? `a value of the type ${typeof value}` : inspect(value, { depth: 0 });
            throw new Error(`init(): '${prefix}${name}' must be ${mustBe}, got ${shown}.`);
        }
    }
    return given;
}

function readGroup(name: string, value: unknown, rules: Record<string, Rule>): object | undefined {
    return typeof value === 'object' ? readOptions(value!, rules, `${name}.`) : undefined;
}

function readMonitoring(monitoring: MonitoringOptions): object | undefined {
    if (typeof monitoring === 'object' && (monitoring.enabled ?? null) === null) {
        throw new Error("init(): 'monitoring' needs 'enabled: true' or 'enabled: false'. Monitoring is off by default since version 3.0.");
    }
    const isSaving = monitoring.enabled && monitoring.scrapeMode !== 'local';
    return readGroup('monitoring', monitoring, isSaving ? MONITORING_OPTIONS : { ...MONITORING_OPTIONS, pushIntervalMs: ANYTHING });
}

/** '' and 0 mean a generated id. */
function readInstanceId(id: unknown): string | undefined {
    return typeof id === 'string' || Number.isFinite(id) ? `${id || ''}` : undefined;
}

function readCleanupInterval(interval: number | string): number | string {
    withContext(`init(): 'reactiveTaskCleanupInterval'`, () => createIntervalFunction(interval));
    return interval;
}

function isTimeZone(tz: string): boolean {
    try {
        createCronFunction('* * * * *', { cronOptions: { tz } })();
        return true;
    } catch {
        return false;
    }
}
