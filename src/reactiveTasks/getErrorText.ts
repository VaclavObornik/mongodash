import { inspect } from 'util';

/** Text for `lastError`. A handler can reject with any value, and the message of an error can be any value too. */
export function getErrorText(reason: unknown): string {
    if (typeof reason === 'string') return reason;

    const message = (reason as { message?: unknown } | null | undefined)?.message;
    if (typeof message === 'string') return message || 'Unknown error';

    return inspect(message ?? reason, { compact: true, breakLength: Infinity });
}
