import { inspect, types } from 'util';
import { clientError } from './clientError';
import { hasSentKeys } from './reactiveTasks/queryFilter';

/** An empty form field. `0` and `false` are not blank, because both can be an id. */
const isBlank = (value: unknown): boolean => value === '' || value === null || value === undefined;

export const blankToUndefined = <T>(value: T): T | undefined => (isBlank(value) ? undefined : value);

function refuseFields(names: string[]): void {
    if (names.length > 0) throw clientError(400, `Empty field: ${names.join(', ')}. Give it a value or leave it out`);
}

/** A list reads a blank value as "no filter". A retry must not: it would select more tasks than the caller wrote down. */
export function refuseBlankFields(filter: object): void {
    refuseFields(Object.entries(filter).flatMap(([name, value]) => (isBlank(value) ? name : [])));
}

/** The values without the objects and the lists around them. The driver writes a Map as an object. */
function listValues(filter: unknown, path = ''): [path: string, value: unknown][] {
    const parts = types.isMap(filter) ? Object.fromEntries(filter) : filter;
    if (!Array.isArray(parts) && !hasSentKeys(parts)) return [[path, parts]];
    // Array.from() also gives the holes of a list, which the driver sends as `null`.
    const entries = Array.isArray(parts) ? Object.entries(Array.from(parts)) : Object.entries(parts);
    return entries.flatMap(([key, part]) => listValues(part, path ? `${path}.${key}` : key));
}

/** The driver reads an undefined value as `null`, or drops the condition when the client has `ignoreUndefined`. */
export function refuseUndefinedParts(filter: object): void {
    refuseFields(listValues(filter).flatMap(([path, value]) => (value === undefined ? path : [])));
}

/** The driver drops a function and, up to version 7, a symbol without a word. A condition that is missing selects more. */
const isDropped = (value: unknown): boolean => ['function', 'symbol'].includes(typeof value) && typeof (value as { toBSON?: unknown }).toBSON !== 'function';

/** The driver writes a promise as an empty object and an Invalid Date as 1970. */
const isMistaken = (value: unknown): boolean => types.isPromise(value) || (types.isDate(value) && Number.isNaN(value.getTime()));

export function refuseUnsentParts(filter: object): void {
    for (const [path, value] of listValues(filter)) {
        if (!isDropped(value) && !isMistaken(value)) continue;
        const shown = types.isPromise(value) ? 'a Promise' : inspect(value);
        throw clientError(400, `'${path}' is ${shown}, which cannot be sent to MongoDB. Write the value itself.`);
    }
}
