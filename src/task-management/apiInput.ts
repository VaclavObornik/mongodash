import { blankToUndefined, refuseBlankFields } from '../blankFilter';
import { clientError } from '../clientError';
import type { Field, Fields, FlagField, Route, Rule, TextField } from './apiDefinition';

type ValueOf<F extends Field> = F extends { readonly commaSeparated: true }
    ? string[]
    : F extends { readonly list: true }
      ? string | string[]
      : F extends TextField
        ? string
        : F extends FlagField
          ? boolean
          : number;

type ValuesOf<F extends Fields> = {
    -readonly [K in keyof F]: F[K] extends { readonly type: 'integer' } | { readonly required: true } ? ValueOf<F[K]> : ValueOf<F[K]> | undefined;
};

/** The types do not hold for request data: an object from a JSON body would reach MongoDB as a query operator. */
function requireString(name: string, value: unknown): string {
    if (typeof value !== 'string') throw clientError(400, `${name} must be a string`);
    return value;
}

function splitByComma(text: string | string[]): string[] {
    return [text]
        .flat()
        .flatMap((item) => item.split(','))
        .map((item) => item.trim());
}

function readText(name: string, field: TextField, value: unknown, unknownValues: Rule): string | string[] {
    const input = field.list && Array.isArray(value) ? value.map((item) => requireString(name, item)) : requireString(name, value);
    const text = field.commaSeparated ? splitByComma(input) : input;
    const known = field.values && Object.keys(field.values);
    if (known && unknownValues === 'refused') {
        const unknown = [text].flat().filter((item) => !known.includes(item));
        if (unknown.length > 0) {
            throw clientError(400, `Unknown ${name}: ${unknown.map((item) => JSON.stringify(item)).join(', ')}. Use only: ${known.join(', ')}`);
        }
    }
    return text;
}

function readFlag(name: string, value: unknown): boolean {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    throw clientError(400, `${name} must be true or false`);
}

/** `Infinity` must not reach the driver, and MongoDB reads `limit: 0` as unlimited. */
function readInteger(field: { minimum: number; maximum?: number; default: number }, value: unknown): number {
    const integer = Math.floor(Number(value));
    const orDefault = (Number.isFinite(integer) && integer) || field.default;
    return Math.min(Math.max(orDefault, field.minimum), field.maximum ?? Infinity);
}

/** Checks and converts the defined fields and ignores the others. */
export function readFields<F extends Fields>(fields: F, input: object, unknownValues: Rule = 'ignored'): ValuesOf<F> {
    const values: Record<string, unknown> = {};
    for (const [name, field] of Object.entries(fields)) {
        const value = (input as Record<string, unknown>)[name];
        if (field.type === 'integer') {
            values[name] = readInteger(field, value);
        } else if (field.type === 'text' && field.required && !value) {
            throw clientError(400, `${name} is required`);
        } else if (value !== undefined) {
            values[name] = field.type === 'flag' ? readFlag(name, value) : readText(name, field, value, unknownValues);
        }
    }
    return values as ValuesOf<F>;
}

const isNoFilter = (field: Field, value: unknown): boolean => (field.type === 'text' && !field.isId ? !value : blankToUndefined(value) === undefined);

/** Leaves the blank fields out or refuses them, as the route says. */
export function applyBlankRule(route: Route, input: object): object {
    if (route.blankFields === 'refused') {
        refuseBlankFields(input);
        return input;
    }
    const values = input as Record<string, unknown>;
    const names = Object.keys(route.fields).filter((name) => !isNoFilter(route.fields[name], values[name]));
    return Object.fromEntries(names.map((name) => [name, values[name]]));
}

/** An ignored field, such as a misspelled filter, would retry more tasks than requested. */
export function checkUnknownFields(route: Route, input: object): void {
    if (route.unknownFields === 'ignored') return;
    const known = Object.keys(route.fields);
    const unknown = Object.keys(input).filter((field) => !known.includes(field));
    if (unknown.length > 0) {
        throw clientError(400, `Unknown field: ${unknown.join(', ')}. Use only: ${known.join(', ')}`);
    }
}
