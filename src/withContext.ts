/** Adds the name of the option or of the task to the error of a function that does not know it. */
export function withContext<T>(context: string, read: () => T): T {
    try {
        return read();
    } catch (error) {
        throw new Error(`${context}: ${(error as Error).message}`);
    }
}
