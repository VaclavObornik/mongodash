import { createSecureHandler } from './createSecureHandler';

export type OnInfo = (info: { message: string; code: string } & Record<string, unknown>) => void;

export const defaultOnInfo: OnInfo = (info) => {
    console.log(info.message);
    if ('error' in info) {
        console.error('ERROR DETAIL:', JSON.stringify(info, null, 2));
    }
};

let globalOnInfo: OnInfo = defaultOnInfo;

/** An error of the handler itself is suppressed. */
export function setGlobalOnInfo(onInfo: OnInfo): void {
    globalOnInfo = createSecureHandler(onInfo);
}

/** Calls the handler that is configured at that moment. */
export const onInfo: OnInfo = (info) => {
    globalOnInfo(info);
};
