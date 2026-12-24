const CronParser = require('cron-parser');

const { Duration } = require('@sapphire/duration');
import { CronExpressionOptions } from 'cron-parser';
import { inspect } from 'util';

const DURATION_PART = /(?:\d+(?:\.\d+)?|\.\d+)(?:e-?\d+)?\s*([a-zμ]+)/gi;

/**
 * For every option that takes a duration. `Duration` alone reads '1M' as one minute and leaves out what it does not know:
 * '1,5h' would be 15 hours.
 */
export function parseDuration(text: string): number {
    const [, sign, value] = `${text}`.match(/^\s*([-+]?)([^]*)$/)!;
    const parts = value.replace(/\ban?\b/gi, '1');
    const units = [...parts.matchAll(DURATION_PART)].map(([, unit]) => unit);
    const leftover = parts.replace(DURATION_PART, ' ').replace(/\band\b|[\s,]+/gi, '');

    if (units.length === 0 || leftover || !units.every((unit) => new Duration(`1${unit}`).offset > 0)) {
        throw new Error(`'${text}' is not a duration. Use numbers with units, for example '500ms', '1.5h', '1h 30m' or '3mo' (months).`);
    }
    if (units.includes('M')) {
        throw new Error(`'${text}' can mean minutes or months. Write 'm' for minutes or 'mo' for months.`);
    }
    return (sign === '-' ? -1 : 1) * new Duration(value).offset;
}

/** A number is in milliseconds. */
export function toMs(duration: number | string): number {
    return typeof duration === 'number' ? duration : parseDuration(duration);
}

/** Refuses Infinity, too. The caller has to look for it first when it has a meaning. */
export function readDuration(option: string, duration: number | string): number {
    let reason = `'${duration}' is negative.`;
    try {
        const ms = Number.isFinite(duration) ? Number(duration) : parseDuration(`${duration}`);
        if (ms >= 0) return ms;
    } catch (error) {
        reason = (error as Error).message;
    }
    throw new Error(`Invalid duration format for '${option}': ${reason}`);
}

/** The driver stores an Invalid Date as 1970, so a time that is too long for a date would be over at once. */
export function isTooLongForDate(ms: number): boolean {
    return Number.isNaN(new Date(Date.now() + ms).getTime());
}

export function isCronExpression(interval: number | string): boolean {
    return typeof interval === 'string' && /^CRON /i.test(interval);
}

let cronTimeZone: string | undefined;

/** One time zone for all options that take a CRON expression. Without it, the one of the process counts. */
export function setCronTimeZone(timeZone: string | undefined): void {
    cronTimeZone = timeZone;
}

/** `cron-parser` fills in the missing fields: an empty expression would mean every minute. */
function refuseMissingFields(expression: unknown): void {
    const text = `${expression ?? ''}`.trim();
    if (!text.startsWith('@') && text.split(/\s+/).length < 5) {
        throw new Error(`a cron expression needs 5 or 6 fields, for example '0 3 * * *'`);
    }
}

type CronOptions = { cronOptions?: CronExpressionOptions; hashSeed?: string };

export function createCronFunction(expression: string, options: CronOptions = {}): (referenceDate?: Date) => Date {
    // Without a seed, every parsing chooses another time for `H`.
    const hashSeed = options.cronOptions?.hashSeed ?? options.hashSeed ?? expression;
    const cronOptions = { tz: cronTimeZone, ...options.cronOptions, hashSeed };

    // Validate immediately
    refuseMissingFields(expression);
    CronParser.CronExpressionParser.parse(expression, cronOptions);

    // We use parse to handle the options correctly, specifically currentDate
    return (referenceDate?: Date) => {
        const opts = { ...cronOptions, currentDate: referenceDate ?? new Date() };
        return CronParser.CronExpressionParser.parse(expression, opts).next().toDate();
    };
}

/**
 * Create a function that returns the next run Date based on an interval specification.
 *
 * Supports:
 * - Number: returns Date that is `interval` milliseconds from now
 * - Duration string: '1h', '24h', '7d' - returns Date that is duration from now
 * - Cron expression: 'CRON 0 3 * * *' (must start with CRON) - returns next cron occurrence
 */
export function createIntervalFunction(
    interval: number | string | ((date?: Date) => Date | number),
    options: CronOptions = {},
): (referenceDate?: Date) => Date {
    if (typeof interval === 'number') {
        // With one that is not positive, the task would always be due and keep a worker busy.
        if (!(interval > 0 && interval < Infinity)) {
            throw new Error(`Invalid interval. It must be a positive, finite number of milliseconds, got ${interval}.`);
        }
        return createDelayFunction(interval);
    }

    if (typeof interval !== 'string') {
        throw new Error(
            `Invalid interval. It must be a number of milliseconds, a duration such as '5m' or a cron expression such as 'CRON 0 3 * * *', ` +
                `got ${inspect(interval, { depth: 0 })}.`,
        );
    }

    if (isCronExpression(interval)) {
        try {
            return createCronFunction(interval.slice('CRON '.length), options);
        } catch (err) {
            throw new Error(`Invalid interval. '${interval}': ${(err as Error).message}.`);
        }
    }

    // Safety check: if it looks like a cron expression but missing prefix, throw
    if (interval.includes('*') && interval.split(' ').length >= 5) {
        throw new Error(`Invalid interval. Cron expressions must start with 'CRON ': write 'CRON ${interval.trim()}'.`);
    }

    let duration: number;
    try {
        duration = parseDuration(interval);
    } catch (err) {
        throw new Error(`Invalid interval. ${(err as Error).message}`);
    }
    if (duration <= 0) {
        throw new Error(`Invalid interval. Duration '${interval}' must be positive.`);
    }
    return createDelayFunction(duration);
}

function createDelayFunction(ms: number): (referenceDate?: Date) => Date {
    if (isTooLongForDate(ms)) {
        throw new Error(`Invalid interval. ${ms} milliseconds from now is too far for a date.`);
    }
    return (referenceDate?: Date) => new Date((referenceDate?.getTime() ?? Date.now()) + ms);
}
