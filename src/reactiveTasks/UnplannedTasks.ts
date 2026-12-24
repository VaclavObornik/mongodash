import { getRealTime } from '../getRealTime';
import { OnError } from '../OnError';

/** The leader plans only the tasks that it has registered itself. The other tasks of this instance wait, and nobody else would notice. */
export class UnplannedTasks {
    private missingSince = new Map<string, number>();
    private reported = new Set<string>();

    constructor(private readonly onError: OnError) {}

    /** @param plannedTasks Undefined for a leader of 2.x, which does not tell them. */
    public check(ownTasks: string[], plannedTasks: string[] | undefined, limitMs: number): void {
        const now = getRealTime();
        const missing = plannedTasks ? ownTasks.filter((task) => !plannedTasks.includes(task)) : [];
        this.missingSince = new Map(missing.map((task) => [task, this.missingSince.get(task) ?? now]));

        const overdue = missing.filter((task) => now - this.missingSince.get(task)! >= limitMs && !this.reported.has(task));
        if (overdue.length === 0) return;

        overdue.forEach((task) => this.reported.add(task));
        this.onError(
            new Error(
                `Nobody plans these reactive tasks: ${overdue.map((task) => `'${task}'`).join(', ')}. The leader is an instance that has not registered them. ` +
                    `Register the same tasks in every process that calls startReactiveTasks(), or give each app its own 'globalsCollection'.`,
            ),
        );
    }

    /** For an instance that leads or starts. A later leader gets the whole time again. */
    public reset(): void {
        this.missingSince.clear();
    }
}
