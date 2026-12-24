const isInt64 = (value: unknown): boolean => typeof value === 'bigint' || (value as { _bsontype?: string } | null | undefined)?._bsontype === 'Long';

/** Like `JSON.stringify`, but an int64 becomes a number, or its digits as text when a number would round it. */
export function toJson(data: unknown): string {
    return JSON.stringify(data, (_key, value: unknown) => {
        if (!isInt64(value)) return value;
        return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
    });
}
