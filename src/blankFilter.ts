import { clientError } from './clientError';

/** An empty form field. `0` and `false` are not blank, because both can be an id. */
const isBlank = (value: unknown): boolean => value === '' || value === null;

export const blankToUndefined = <T>(value: T): T | undefined => (isBlank(value) ? undefined : value);

/** A list reads a blank or undefined value as "no filter". A retry must not: it would select more tasks than the caller wrote down. */
export function refuseBlankFields(filter: object): void {
    const blank = Object.entries(filter).filter(([, value]) => value === undefined || isBlank(value));
    if (blank.length > 0) {
        throw clientError(400, `Empty field: ${blank.map(([name]) => name).join(', ')}. Give it a value or leave it out`);
    }
}
