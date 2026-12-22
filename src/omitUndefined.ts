/** Leaves out the keys set to `undefined`, so that spreading the result cannot overwrite a real value. */
export function omitUndefined<T extends object>(options: T): Partial<T> {
    return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as Partial<T>;
}
