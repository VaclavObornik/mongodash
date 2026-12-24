import * as _debug from 'debug';
import { inspect } from 'util';
import { getErrorText } from '../reactiveTasks/getErrorText';
const debug = _debug('mongodash:testing');

/** A sleep that is longer by this much was a breakpoint or a suspended machine. */
const PAUSE_MS = 1000;

export interface WaitUntilOptions {
    /**
     * Maximum time to wait for the condition to become true.
     * Default: 10000ms
     */
    timeoutMs?: number;
    /**
     * Interval between checks.
     * Default: 50ms
     */
    pollIntervalMs?: number;
    /**
     * How long the condition must remain true to be considered stable.
     * Default: 0 (no stability check)
     */
    stabilityDurationMs?: number;
}

/**
 * Waits until the provided condition function returns true.
 *
 * An error of the condition means "not yet". When the last check before the timeout failed, the timeout error
 * contains the message of that error and has it as its `cause`.
 *
 * A pause of the process between two checks (a breakpoint, a suspended machine) does not count as waiting.
 */
export async function waitUntil(condition: () => boolean | Promise<boolean>, options: WaitUntilOptions = {}): Promise<void> {
    const { timeoutMs = 10000, pollIntervalMs = 50, stabilityDurationMs = 0 } = options;
    requireNumbers({ timeoutMs, pollIntervalMs, stabilityDurationMs });

    let waitedMs = 0;
    let stableSinceMs: number | null = null;

    debug(`Started. Timeout: ${timeoutMs}ms, Poll: ${pollIntervalMs}ms, Stability: ${stabilityDurationMs}ms`);

    while (true) {
        const checkStart = Date.now();
        let isMet = false;
        let failure: { error: unknown } | null = null;
        try {
            isMet = await condition();
        } catch (error) {
            debug(`Condition threw error:`, error);
            failure = { error };
        }

        if (isMet) {
            stableSinceMs ??= waitedMs;
            if (waitedMs - stableSinceMs >= stabilityDurationMs) return;
        } else {
            stableSinceMs = null;
        }

        // Only after the check: a machine that stood still must not skip the last one.
        if (waitedMs >= timeoutMs) throw createTimeoutError(timeoutMs, failure);

        waitedMs += Math.max(0, Date.now() - checkStart);
        waitedMs += await sleep(pollIntervalMs);
    }
}

function requireNumbers(options: Record<string, unknown>): void {
    for (const [name, value] of Object.entries(options)) {
        if (typeof value !== 'number' || Number.isNaN(value)) {
            throw new Error(`'${name}' must be a number of milliseconds, but it is ${inspect(value)}.`);
        }
    }
}

function createTimeoutError(timeoutMs: number, failure: { error: unknown } | null): Error {
    const message = `waitUntil timeout after ${timeoutMs}ms (adjusted for pauses)`;
    if (!failure) return new Error(message);
    return Object.assign(new Error(`${message}. The last check failed: ${getErrorText(failure.error)}`), { cause: failure.error });
}

/** Returns how long it slept, without a pause of the process. */
async function sleep(ms: number): Promise<number> {
    const start = Date.now();
    await new Promise((resolve) => setTimeout(resolve, ms));
    const sleptMs = Date.now() - start;

    if (sleptMs > ms + PAUSE_MS) return ms;
    // A test can freeze Date or set it back, but the timer has waited.
    return Math.max(sleptMs, ms, 1);
}
