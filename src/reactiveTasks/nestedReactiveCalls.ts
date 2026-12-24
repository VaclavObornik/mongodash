import { createHandlerScope } from '../nestedCalls';

/** Not shared with the cron tasks: a cron task can really wait for stopReactiveTasks(). */
export const {
    runHandler: runReactiveHandler,
    runOutsideOfHandler: runOutsideOfReactiveHandler,
    isCalledByHandler: isCalledByReactiveHandler,
} = createHandlerScope();
