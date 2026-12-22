import { inspect } from 'util';

const MAX_LENGTH = 10_000;
const CUT_MARK = '... (cut)';

/** Text for `lastError`. A handler can reject with any value, and the message of an error can be any value too. */
export function getErrorText(reason: unknown): string {
    try {
        return cutText(describe(reason), MAX_LENGTH);
    } catch {
        return 'Unknown error';
    }
}

export function cutText(text: string, maxLength: number): string {
    return text.length <= maxLength ? text : text.slice(0, Math.max(0, maxLength - CUT_MARK.length)) + CUT_MARK;
}

function describe(reason: unknown): string {
    if (typeof reason === 'string') return reason;

    const message = (reason as { message?: unknown } | null | undefined)?.message;
    if (typeof message === 'string') return message || 'Unknown error';

    return inspect(message ?? reason, { compact: true, breakLength: Infinity });
}
