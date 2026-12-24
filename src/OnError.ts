import { types } from 'util';
import { createSecureHandler } from './createSecureHandler';
import { getErrorText } from './reactiveTasks/getErrorText';

export type OnError = (error: Error) => void;

export const defaultOnError: OnError = (error) => {
    console.error(error);
};

let globalOnError: OnError = defaultOnError;

/** When the handler itself fails, the console is the last place that can show the error. */
export function setGlobalOnError(onError: OnError): void {
    globalOnError = createSecureHandler(
        (value) => onError(toError(value)),
        (reason, [error]) => {
            console.error(error);
            console.error('The onError function of mongodash failed on the error above:', reason);
        },
    );
}

/** Calls the handler that is configured at that moment. */
export const onError: OnError = (error) => {
    globalOnError(error);
};

/** A handler can throw any value. */
function toError(reason: unknown): Error {
    // An error from another context (vm, Jest) is no `instanceof Error`, and one made without its constructor is not native.
    if (types.isNativeError(reason) || reason instanceof Error) return reason;
    return Object.assign(new Error(getErrorText(reason)), { cause: reason });
}
