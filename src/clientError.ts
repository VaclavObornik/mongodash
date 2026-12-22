/** An error caused by the caller's input. The dashboard shows its message to the client and uses the HTTP status. */
export function clientError(statusCode: number, message: string): Error & { statusCode: number } {
    return Object.assign(new Error(message), { statusCode });
}
