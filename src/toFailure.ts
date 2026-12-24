/** An empty value means "no error" to the rest of the code and to `onError`, so a rejection with one needs a real error. */
export function toFailure(reason: unknown, source = 'The handler'): Error {
    return (reason || new Error(`${source} rejected without an error.`)) as Error;
}
