/** Timeouts, interruptions, overload and changes of the replica set. They say nothing about the command. */
const TEMPORARY_ERROR_CODES = [
    6, 7, 24, 43, 46, 50, 63, 64, 89, 91, 107, 112, 117, 133, 134, 136, 145, 150, 175, 189, 202, 234, 237, 262, 279, 317, 355, 365, 384, 402, 433, 449, 462,
    471, 473, 485, 9001, 10107, 11600, 11601, 11602, 13388, 13435, 13436,
];
/** The driver and the server also mark such errors, among them codes that this version does not know. */
const TEMPORARY_ERROR_LABELS = ['RetryableError', 'RetryableWriteError', 'SystemOverloadedError', 'TransientTransactionError', 'ResumableChangeStreamError'];

type ServerError = Error & { code?: unknown; errorLabels?: unknown };

function isTemporary({ name, errorLabels }: ServerError, code: number): boolean {
    return (
        TEMPORARY_ERROR_CODES.includes(code) ||
        // The write was done, only its confirmation is missing.
        name === 'MongoWriteConcernError' ||
        (Array.isArray(errorLabels) && errorLabels.some((label) => TEMPORARY_ERROR_LABELS.includes(label)))
    );
}

/** NaN without a code. A client with `promoteValues: false` gets it as an object. */
export function getErrorCode(error: unknown): number {
    return Number((error as ServerError)?.code ?? NaN);
}

/**
 * The code of the server when it has answered that it cannot do this, so another try alone does not help.
 *
 * An unknown code counts as a refusal. Its caller proves a refusal before it leaves a document out, but a
 * lasting error taken for a temporary one would repeat the same changes forever, and no task would go on.
 */
export function getRefusalCode(error: unknown): number | null {
    const code = getErrorCode(error);
    return Number.isInteger(code) && !isTemporary(error as ServerError, code) ? code : null;
}

export function isRefusedByServer(error: unknown): boolean {
    return getRefusalCode(error) !== null;
}

/** No answer in time: the limit can come from the command, or from the client for its operations or its sockets. */
export function isTimeout(error: unknown): boolean {
    return getErrorCode(error) === 50 || ['MongoOperationTimeoutError', 'MongoNetworkTimeoutError'].includes((error as Error).name);
}

/** The message without the names of the steps that passed the error on. */
export function getServerReason(error: Error): string {
    return error.message.split(' :: caused by :: ').pop()!;
}
