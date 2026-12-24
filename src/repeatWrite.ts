import { onError } from './OnError';
import { isClientClosedError } from './reactiveTasks/ReactiveTaskTypes';
import { isRefusedByServer } from './reactiveTasks/serverErrors';

const FIRST_PAUSE_MS = 250;
const LONGEST_PAUSE_MS = 5000;

/**
 * Repeats a write that failed because of the connection or the state of the cluster. Such a write may have been stored,
 * so it must be safe to repeat. `canRepeat` is asked after each failure.
 */
export async function repeatWrite<T>(write: () => Promise<T>, canRepeat: () => boolean): Promise<T> {
    for (let pauseMs = FIRST_PAUSE_MS; ; pauseMs = Math.min(2 * pauseMs, LONGEST_PAUSE_MS)) {
        try {
            return await write();
        } catch (error) {
            if (isRefusedByServer(error) || isClientClosedError(error) || !canRepeat()) throw error;
            onError(error as Error);
            await new Promise((resolve) => setTimeout(resolve, pauseMs));
        }
    }
}
