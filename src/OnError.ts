import { createSecureHandler } from './createSecureHandler';

export type OnError = (error: Error) => void;

export const defaultOnError: OnError = (error) => {
    console.error(error);
};

let globalOnError: OnError = defaultOnError;

/** An error of the handler itself is suppressed. */
export function setGlobalOnError(onError: OnError): void {
    globalOnError = createSecureHandler(onError);
}

/** Calls the handler that is configured at that moment. */
export const onError: OnError = (error) => {
    globalOnError(error);
};
