import { createSecureHandler } from './createSecureHandler';

export type OnInfo = (info: { message: string; code: string } & Record<string, unknown>) => void;

export const defaultOnInfo: OnInfo = (info) => {
    console.log(info.message);
    if ('error' in info) {
        console.error('ERROR DETAIL:', JSON.stringify(info, null, 2));
    }
};

let globalOnInfo: OnInfo = defaultOnInfo;

/** Only the first failure of the handler is printed, because a handler that always fails would fill the console. */
export function setGlobalOnInfo(onInfo: OnInfo): void {
    let isFailureReported = false;

    globalOnInfo = createSecureHandler(onInfo, (reason) => {
        if (isFailureReported) return;
        isFailureReported = true;
        console.error('The onInfo function of mongodash failed. Its next failures will not be reported:', reason);
    });
}

/** Calls the handler that is configured at that moment. */
export const onInfo: OnInfo = (info) => {
    globalOnInfo(info);
};
