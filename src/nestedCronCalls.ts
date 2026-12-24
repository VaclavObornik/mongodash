import { createHandlerScope } from './nestedCalls';

export const { runHandler: runCronHandler, runOutsideOfHandler: runOutsideOfCronHandler, isCalledByHandler: isCalledByCronHandler } = createHandlerScope();
