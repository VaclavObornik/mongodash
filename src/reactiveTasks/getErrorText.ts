import { inspect, types } from 'util';

const MAX_LENGTH = 10_000;
const CUT_MARK = '... (cut)';
/** One level more than `inspect` prints. */
const MAX_DEPTH = 3;
/** `inspect` prints this many items of an array, a Map or a Set. */
const MAX_ITEMS = 100;
/** Enough values to fill the text. Without a limit, a huge rejected value would block the process. */
const MAX_VALUES = 2_000;
const ONE_LINE = { compact: true, breakLength: Infinity } as const;

/** Text for `lastError`. A handler can reject with any value, and the message of an error can be any value too. */
export function getErrorText(reason: unknown): string {
    try {
        return cutText(describe(reason), MAX_LENGTH);
    } catch {
        return 'Unknown error';
    }
}

/** The same, but the message of an error follows its name. */
export function getNamedErrorText(reason: unknown): string {
    try {
        if (isError(reason) && typeof reason.message === 'string' && reason.message) return cutText(String(reason), MAX_LENGTH);
    } catch {
        // Then the other one has a text for it.
    }
    return getErrorText(reason);
}

export function cutText(text: string, maxLength: number): string {
    if (text.length <= maxLength) return text;
    const kept = text.slice(0, Math.max(0, maxLength - CUT_MARK.length));
    return kept.replace(/[\uD800-\uDBFF]$/, '') + CUT_MARK;
}

function describe(reason: unknown): string {
    if (typeof reason === 'string') return reason;

    const message = (reason as { message?: unknown } | null | undefined)?.message;
    if (typeof message === 'string') return message || describeWithoutMessage(reason as Partial<ErrorWithCode>);

    return inspect(withoutStacks(message ?? reason, 0, { copies: new Map(), valuesLeft: MAX_VALUES }), ONE_LINE);
}

const isError = (value: unknown): value is Error => types.isNativeError(value) || value instanceof Error;

type ErrorWithCode = Error & { code: unknown };

/** The refused connection to a host with several addresses is such an error. */
function describeWithoutMessage({ name, constructor, code }: Partial<ErrorWithCode>): string {
    const ownName = [name, constructor?.name].find((text) => text && typeof text === 'string' && !['Error', 'Object'].includes(text));
    const hasCode = typeof code === 'number' || (typeof code === 'string' && code !== '');
    return hasCode ? `${ownName ?? 'Error'} (${code})` : (ownName ?? 'Unknown error');
}

const printedAs = (text: string) => ({ [inspect.custom]: () => text });

interface CopyState {
    copies: Map<unknown, unknown>;
    valuesLeft: number;
}

/** `inspect` prints an error with its stack, which shows file paths and source lines of the server. Returns a copy without errors. */
function withoutStacks(value: unknown, depth: number, state: CopyState): unknown {
    if (isError(value)) {
        const { name, message } = value;
        return printedAs(typeof message === 'string' && message ? `[${name}: ${cutText(message, MAX_LENGTH)}]` : `[${name}]`);
    }
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return value;
    if (state.copies.has(value)) return state.copies.get(value);
    if (depth > MAX_DEPTH) return printedAs(Array.isArray(value) ? '[Array]' : '[Object]');
    if (state.valuesLeft <= 0) return printedAs('...');

    const copyOf = (item: unknown) => {
        state.valuesLeft--;
        return withoutStacks(item, depth + 1, state);
    };
    const remember = <T>(copy: T): T => {
        state.copies.set(value, copy);
        return copy;
    };

    if (Array.isArray(value)) {
        const copy = remember<unknown[]>([]);
        const shown = value.length > MAX_ITEMS ? MAX_ITEMS - 1 : value.length;
        for (let i = 0; i < shown; i++) copy.push(copyOf(value[i]));
        if (shown < value.length) copy.push(printedAs(`... ${value.length - shown} more items`));
        return copy;
    }
    if (value instanceof Map) {
        const copy = remember(new Map());
        for (const [key, item] of value) {
            if (copy.size >= MAX_ITEMS) break;
            copy.set(copyOf(key), copyOf(item));
        }
        return copy;
    }
    if (value instanceof Set) {
        const copy = remember(new Set());
        for (const item of value) {
            if (copy.size >= MAX_ITEMS) break;
            copy.add(copyOf(item));
        }
        return copy;
    }
    if (hasOnlyProperties(value)) {
        const copy = remember(Object.create(Object.getPrototypeOf(value)));
        for (const key of Reflect.ownKeys(value)) {
            if (state.valuesLeft <= 0) break;
            const property = Object.getOwnPropertyDescriptor(value, key);
            if (!property) continue;
            if ('value' in property) property.value = copyOf(property.value);
            Object.defineProperty(copy, key, property);
        }
        return copy;
    }
    // A Date, an ObjectId or an object with its own format is printed as it is, unless that shows a stack.
    return /\n\s+at /.test(inspect(value, ONE_LINE)) ? printedAs(`[${value.constructor?.name || 'Object'}]`) : value;
}

/** False for a Date, an ObjectId and other objects that a copy of the properties would break. */
function hasOnlyProperties(value: object): boolean {
    return Object.prototype.toString.call(value) === '[object Object]' && !(inspect.custom in value);
}
