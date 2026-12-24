/** The number that an option means. A text comes from the environment, and an empty one is not 0. NaN for anything else. */
export function readNumber(value: unknown): number {
    if (typeof value === 'string') return value.trim() === '' ? NaN : Number(value);
    return typeof value === 'number' ? value : NaN;
}
