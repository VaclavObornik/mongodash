import { onError } from './OnError';
import { getErrorText } from './reactiveTasks/getErrorText';
import { RepeatedFailures } from './reactiveTasks/RepeatedFailures';

/** `cronTaskFilter` or `reactiveTaskFilter`. The workers ask it in every poll, so it has to answer at once. */
export class TaskFilter {
    private readonly failures = new Map<string, RepeatedFailures>();

    constructor(
        private readonly option: string,
        private readonly filter: (taskName: string) => unknown,
    ) {}

    /** For the registration of a task: a promise would count as true, so every instance would run the task. */
    public refusePromise(taskName: string): void {
        let answer: unknown;
        try {
            answer = this.filter(taskName);
        } catch {
            return; // The filter can depend on something that is not ready yet.
        }
        this.checkAnswer(answer);
    }

    /** A filter that fails for one task leaves out only that task. */
    public allows(taskName: string): boolean {
        try {
            const answer = this.filter(taskName);
            this.checkAnswer(answer);
            this.failures.delete(taskName);
            return Boolean(answer);
        } catch (reason) {
            this.reportFailure(taskName, reason);
            return false;
        }
    }

    private checkAnswer(answer: unknown): void {
        if (typeof (answer as PromiseLike<unknown> | null)?.then !== 'function') return;
        Promise.resolve(answer).catch(() => undefined);
        throw new TypeError(`${this.option} must return true or false, not a promise.`);
    }

    private reportFailure(taskName: string, reason: unknown): void {
        const failures = this.failures.get(taskName) ?? new RepeatedFailures();
        this.failures.set(taskName, failures);
        const message = `${this.option} failed for the task '${taskName}', so this instance does not run it: ${getErrorText(reason)}`;
        if (failures.shouldReport({ message })) onError(Object.assign(new Error(message), { cause: reason }));
    }
}
