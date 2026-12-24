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

function findUndefined(value: unknown, path: string): string[] {
    if (value === undefined) return [path];
    if (!Array.isArray(value) && !hasSentKeys(value)) return [];
    return Object.entries(value).flatMap(([key, part]) => findUndefined(part, `${path}.${key}`));
}

/** The driver reads an undefined value as `null`, or drops the condition when the client has `ignoreUndefined`. */
export function refuseUndefinedParts(filter: object): void {
    refuseFields(Object.entries(filter).flatMap(([name, value]) => findUndefined(value, name)));
}
