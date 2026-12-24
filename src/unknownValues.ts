import { clientError } from './clientError';

export function refuseUnknownValues(name: string, values: unknown[], known: readonly string[]): void {
    const unknown = values.filter((value) => !known.some((item) => item === value));
    if (unknown.length > 0) {
        throw clientError(400, `Unknown ${name}: ${unknown.map((value) => String(JSON.stringify(value))).join(', ')}. Use only: ${known.join(', ')}`);
    }
}

/** Levenshtein distance: how many letters to add, remove or replace. */
function countEdits(from: string, to: string): number {
    let previous = Array.from({ length: to.length + 1 }, (_, index) => index);
    for (let i = 1; i <= from.length; i++) {
        const current = [i];
        for (let j = 1; j <= to.length; j++) {
            current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (from[i - 1] === to[j - 1] ? 0 : 1));
        }
        previous = current;
    }
    return previous[to.length];
}

/** The known name that this one is most likely a typo of. */
export function findSimilarName(name: string, known: readonly string[]): string | undefined {
    const maxEdits = Math.min(2, name.length / 3);
    // First by the length, because a name from an HTTP request can have a million letters.
    const [closest] = known
        .filter((item) => Math.abs(item.length - name.length) <= maxEdits)
        .map((item) => ({ item, edits: countEdits(name.toLowerCase(), item.toLowerCase()) }))
        .sort((a, b) => a.edits - b.edits);
    return closest?.edits <= maxEdits ? closest.item : undefined;
}

/** The names that are not known, each with the known one that it is most likely a typo of. */
export function describeUnknownNames(names: readonly string[], known: readonly string[]): string[] {
    const unknown = names.filter((name) => !known.includes(name));
    // An HTTP request can also have a million names, and comparing them all would block the process.
    if (unknown.length > 10) return unknown;
    return unknown.map((name) => {
        const similar = findSimilarName(name, known);
        return similar ? `${name} (did you mean '${similar}'?)` : name;
    });
}

export const isPlainObject = (value: unknown): boolean =>
    typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** An instance of a class can have fields of its own, such as an injected service. Only a likely typo of an option is a mistake there. */
export function isMistakenOption(options: object, name: string, known: readonly string[]): boolean {
    if (known.includes(name)) return false;
    return isPlainObject(options) || (!name.startsWith('_') && findSimilarName(name, known) !== undefined);
}

export function findUnknownOptions(options: unknown, known: object, prefix = ''): string[] {
    if (typeof options !== 'object' || options === null) return [];
    const knownNames = Object.keys(known);
    const names = Object.entries(options).flatMap(([name, value]) => (value !== undefined && isMistakenOption(options, name, knownNames) ? name : []));
    return describeUnknownNames(names, knownNames).map((description) => prefix + description);
}

/** An ignored field, such as a misspelled filter, would select more tasks than the caller wrote down. */
export function refuseUnknownFields(input: object, known: readonly string[]): void {
    const unknown = describeUnknownNames(Object.keys(input), known);
    if (unknown.length > 0) {
        throw clientError(400, `Unknown field: ${unknown.join(', ')}. Use only: ${known.join(', ')}`);
    }
}
