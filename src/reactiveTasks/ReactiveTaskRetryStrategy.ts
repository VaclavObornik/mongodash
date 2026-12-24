import { inspect } from 'util';
import { createCronFunction, isTooLongForDate, parseDuration, toMs } from '../parseInterval';
import { readNumber } from '../readNumber';
import { RetryPolicy } from './ReactiveTaskTypes';

const LAST_DATE = new Date(8.64e15);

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
            const factor = readNumber(policy.factor ?? 2);
            if (!(factor > 0 && factor < Infinity)) {
                throw new Error(`Retry policy: 'factor' must be a positive number, got ${inspect(policy.factor)}.`);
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
                createCronFunction(policy.expression);
            } catch (err) {
                throw new Error(`Invalid cron expression '${policy.expression}': ${(err as Error).message}`);
            }
        }

        const maxAttempts = readNumber(policy.maxAttempts ?? -1);
        if (!(maxAttempts === -1 || maxAttempts === Infinity || (Number.isInteger(maxAttempts) && maxAttempts >= 0))) {
            throw new Error(`Retry policy: 'maxAttempts' must be an integer, or -1 for no limit, got ${inspect(policy.maxAttempts)}.`);
        }

        // Validate optional maxDuration if provided
        if (policy.maxDuration || Number.isNaN(policy.maxDuration)) {
            this.validateDuration('maxDuration', policy.maxDuration);
        }
    }

    private validateDuration(fieldName: string, value: string | number | undefined): void {
        if (value === undefined || value === null || value === '') {
            throw new Error(`Retry policy requires '${fieldName}' to be specified.`);
        }
        let parsed: number;
        try {
            parsed = Number.isFinite(value) ? (value as number) : parseDuration(value as string);
        } catch (error) {
            throw new Error(`Invalid duration format for '${fieldName}': ${(error as Error).message}`);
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
        if (this.policy.type === 'cron') {
            return createCronFunction(this.policy.expression)();
        }
        const delay = this.getDelay(this.policy, attempts);
        return isTooLongForDate(delay) ? LAST_DATE : new Date(Date.now() + delay);
    }

    private getDelay(policy: Exclude<RetryPolicy, { type: 'cron' }>, attempts: number): number {
        switch (policy.type) {
            case 'fixed':
                return toMs(policy.interval);
            case 'linear':
                return toMs(policy.interval) * attempts;
            case 'exponential': {
                // Without the limit, a `min` of 0 gives NaN after many attempts, because 0 * Infinity is no number.
                const growth = Math.min(Number(policy.factor ?? 2) ** (attempts - 1), Number.MAX_VALUE);
                return Math.min(toMs(policy.max ?? Infinity) || Infinity, toMs(policy.min) * growth);
            }
            case 'series':
                // Failure number n waits for interval number n. After the last interval, the last one repeats.
                return toMs(policy.intervals[Math.min(Math.max(0, attempts - 1), policy.intervals.length - 1)]);
            default:
                // This should never happen since we validate in constructor
                throw new Error(`Unknown retry policy type: ${(policy as { type: string }).type}`);
        }
    }

    /**
     * Determines if the task should be marked as permanently failed.
     * @param attempts Number of attempts consumed so far (including the one that just failed)
     * @param firstErrorAt When the first error in this sequence occurred
     */
    public shouldFail(attempts: number, firstErrorAt?: Date | null): boolean {
        // Check Max Attempts
        const maxAttempts = Number(this.policy.maxAttempts ?? -1);
        if (maxAttempts !== -1 && attempts >= maxAttempts) {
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
