import * as cronParserPkg from 'cron-parser';
import { RetryPolicy } from './ReactiveTaskTypes';

const { Duration } = require('@sapphire/duration');

// Handle CommonJS/ESM interop
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const CronExpressionParser = (cronParserPkg as any).default || (cronParserPkg as any).CronExpressionParser;

/** A number is in milliseconds, as everywhere else in the task options. */
const toMs = (value: number | string): number => (typeof value === 'number' ? value : new Duration(value).offset);

export class ReactiveTaskRetryStrategy {
    constructor(public readonly policy: RetryPolicy) {
        // Validate policy at construction time
        this.validatePolicy();
    }

    private validatePolicy(): void {
        const policy = this.policy;
        const validTypes = ['fixed', 'linear', 'exponential', 'series', 'cron'];
        if (!validTypes.includes(policy.type)) {
            throw new Error(`Invalid retry policy type: '${policy.type}'. Valid types: ${validTypes.join(', ')}`);
        }

        // Validate duration strings based on policy type
        if (policy.type === 'fixed' || policy.type === 'linear') {
            this.validateDuration('interval', policy.interval);
        }

        if (policy.type === 'exponential') {
            this.validateDuration('min', policy.min);
            if (policy.max !== undefined && policy.max !== null) {
                this.validateDuration('max', policy.max);
            }
        }

        if (policy.type === 'series') {
            if (!policy.intervals || policy.intervals.length === 0) {
                throw new Error("Series retry policy requires non-empty 'intervals' array.");
            }
            policy.intervals.forEach((interval, index) => {
                this.validateDuration(`intervals[${index}]`, interval);
            });
        }

        if (policy.type === 'cron') {
            try {
                CronExpressionParser.parse(policy.expression, { currentDate: new Date() });
            } catch (err) {
                throw new Error(`Invalid cron expression '${policy.expression}': ${(err as Error).message}`);
            }
        }

        // Validate optional maxDuration if provided
        if (policy.maxDuration) {
            this.validateDuration('maxDuration', policy.maxDuration);
        }
    }

    private validateDuration(fieldName: string, value: string | number | undefined): void {
        if (!value && value !== 0) {
            throw new Error(`Retry policy requires '${fieldName}' to be specified.`);
        }
        const parsed = toMs(value);
        if (!Number.isFinite(parsed)) {
            throw new Error(`Invalid duration format for '${fieldName}': '${value}'. Use formats like '100ms', '1s', '5m', '1h'.`);
        }
        if (parsed < 0) {
            throw new Error(`Duration '${fieldName}' must be non-negative, got '${value}'.`);
        }
    }

    /**
     * When the next attempt starts, counted from now.
     * @param attempts Number of attempts consumed so far (including the one that just failed)
     */
    public calculateNextRetry(attempts: number): Date {
        const now = new Date();

        if (this.policy.type === 'fixed') {
            const delay = toMs(this.policy.interval) || 0;
            return new Date(now.getTime() + delay);
        } else if (this.policy.type === 'linear') {
            const interval = toMs(this.policy.interval) || 0;
            return new Date(now.getTime() + interval * attempts);
        } else if (this.policy.type === 'exponential') {
            const min = toMs(this.policy.min) || 0;
            const max = toMs(this.policy.max ?? Infinity) || Infinity;
            const factor = this.policy.factor ?? 2;
            const delay = Math.min(max, min * Math.pow(factor, attempts - 1));
            return new Date(now.getTime() + delay);
        } else if (this.policy.type === 'series') {
            const intervals = this.policy.intervals;
            // Failure number n waits for interval number n. After the last interval, the last one repeats.
            const index = Math.min(Math.max(0, attempts - 1), intervals.length - 1);
            const delay = toMs(intervals[index]) || 0;
            return new Date(now.getTime() + delay);
        } else if (this.policy.type === 'cron') {
            // Cron expression was validated in constructor, so this should not fail
            const interval = CronExpressionParser.parse(this.policy.expression, {
                currentDate: now,
            });
            return interval.next().toDate();
        } else {
            // This should never happen since we validate in constructor
            throw new Error(`Unknown retry policy type: ${(this.policy as unknown as { type: string }).type}`);
        }
    }

    /**
     * Determines if the task should be marked as permanently failed.
     * @param attempts Number of attempts consumed so far (including the one that just failed)
     * @param firstErrorAt When the first error in this sequence occurred
     */
    public shouldFail(attempts: number, firstErrorAt?: Date | null): boolean {
        // Check Max Attempts
        if (this.policy.maxAttempts !== undefined && this.policy.maxAttempts !== -1 && attempts >= this.policy.maxAttempts) {
            return true;
        }

        // Check Max Duration
        if (this.policy.maxDuration && firstErrorAt) {
            const maxDurationMs = toMs(this.policy.maxDuration) || 0;
            const elapsed = Date.now() - firstErrorAt.getTime();
            if (elapsed > maxDurationMs) {
                return true;
            }
        }

        return false;
    }
}
