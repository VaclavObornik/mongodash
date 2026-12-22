import { inspect, types } from 'util';

const MAX_LENGTH = 10_000;
const CUT_MARK = '... (cut)';
/** One level more than `inspect` prints. */
const MAX_DEPTH = 3;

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

    const text = inspect(replaceErrors(message ?? reason), { compact: true, breakLength: Infinity });
    // Errors that replaceErrors() does not reach, for example in a Map, still print their stack.
    return text.replace(/\n\s+at .*/g, '');
}

/** `inspect` prints an error with its stack, which shows the file paths of the server. Returns a copy without them. */
function replaceErrors(value: unknown, depth = 0, copies = new Map<unknown, unknown>()): unknown {
    if (types.isNativeError(value) || value instanceof Error) {
        const { name, message } = value as Error;
        const text = typeof message === 'string' && message ? `[${name}: ${message}]` : `[${name}]`;
        return { [inspect.custom]: () => text };
    }
    if (depth > MAX_DEPTH || !hasOnlyProperties(value)) return value;
    if (copies.has(value)) return copies.get(value);

    const copy = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
    copies.set(value, copy);
    const properties = Object.getOwnPropertyDescriptors(value);
    for (const property of Object.values(properties)) {
        if ('value' in property) property.value = replaceErrors(property.value, depth + 1, copies);
    }
    return Object.defineProperties(copy, properties);
}

/** False for a Date, a Map, an ObjectId and other objects that a copy of the properties would break. */
function hasOnlyProperties(value: unknown): value is object {
    if (typeof value !== 'object' || value === null) return false;
    const isObject = Object.prototype.toString.call(value) === '[object Object]';
    return Array.isArray(value) || (isObject && !(inspect.custom in value));
}
