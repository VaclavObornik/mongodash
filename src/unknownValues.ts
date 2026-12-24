import { clientError } from './clientError';

export function refuseUnknownValues(name: string, values: unknown[], known: readonly string[]): void {
    const unknown = values.filter((value) => !known.some((item) => item === value));
    if (unknown.length > 0) {
        throw clientError(400, `Unknown ${name}: ${unknown.map((value) => String(JSON.stringify(value))).join(', ')}. Use only: ${known.join(', ')}`);
    }
}
