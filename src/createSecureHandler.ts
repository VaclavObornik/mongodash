/** The wrapped function never throws or rejects. Instead, `onFailure` gets the reason and the arguments of the call. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createSecureHandler<T extends (...args: any[]) => any>(handler: T, onFailure: (reason: unknown, args: Parameters<T>) => void): T {
    const reportFailure = (reason: unknown, args: Parameters<T>): void => {
        try {
            onFailure(reason, args);
        } catch {
            // nobody is left to tell
        }
    };

    return ((...args: Parameters<T>) => {
        try {
            const result = handler(...args);
            // Promise.resolve adopts any thenable safely (even one without .catch).
            if (result && typeof result.then === 'function') {
                return Promise.resolve(result).catch((reason) => reportFailure(reason, args));
            }
            return result;
        } catch (reason) {
            return reportFailure(reason, args);
        }
    }) as T;
}
