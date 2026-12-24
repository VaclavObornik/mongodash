import { omitUndefined } from './omitUndefined';
import { defaultOnError, OnError } from './OnError';

// The other files use `import * as _debug`. The build of the dashboard also compiles this one (task-management/types.ts -> cronTasks.ts),
// and its compiler refuses to call a namespace.
const debug = require('debug')('mongodash:ConcurrentRunner') as (...args: unknown[]) => void;

export interface ConcurrentRunnerOptions {
    concurrency: number;
}

export interface SourceOptions {
    minPollMs: number;
    maxPollMs: number;
    jitterMs: number;
}

interface SourceState {
    name: string;
    options: SourceOptions;
    nextRunAt: number;
    currentBackoff: number;
    // Grows with every change of the schedule, so that a poll knows whether its result is out of date.
    scheduleVersion: number;
}

/** Belongs to one call of {@link TryRunATaskCallback}. */
export interface PollContext {
    /**
     * Sets the time of the next poll (ms since 1970), for a poll that knows when the next work is due. When the schedule has changed since
     * this poll started, by `speedUp()` or a newer poll, it can only make the next poll earlier.
     */
    setNextRunAt(runAt: number): void;
}

export type TryRunATaskCallback = (sourceName: string, poll: PollContext) => Promise<void>;

export class ConcurrentRunner {
    private options: ConcurrentRunnerOptions;
    private sources: Map<string, SourceState> = new Map();
    // Every start has its own, so that a worker that ends late cannot go on in the next run.
    private currentRun = { isActive: false };
    private workers: Promise<void>[] = [];
    private wakeUpSignals: (() => void)[] = [];
    private tryRunATask: TryRunATaskCallback | null = null;
    private _activeWorkerCount = 0;
    private lastCheckAt = 0;

    constructor(
        options: ConcurrentRunnerOptions,
        private onError: OnError = defaultOnError,
    ) {
        this.options = options;
    }

    public registerSource(name: string, options: SourceOptions): void {
        if (this.sources.has(name)) {
            throw new Error(`Source ${name} is already registered.`);
        }
        this.sources.set(name, {
            name,
            options,
            nextRunAt: Date.now(),
            currentBackoff: options.minPollMs,
            scheduleVersion: 0,
        });
        this.wakeUpOneWorker();
    }

    public hasSource(name: string): boolean {
        return this.sources.has(name);
    }

    public start(tryRunATask: TryRunATaskCallback): void {
        if (this.currentRun.isActive) return;
        const run = { isActive: true };
        this.currentRun = run;
        this.tryRunATask = tryRunATask;

        // The sources stay after a stop, and the next poll that the last run has planned can be far away.
        this.resetSchedules();

        // 0 means no workers, for example in an instance that only plans tasks. 0.5 means one.
        const { concurrency } = this.options;
        const effectiveConcurrency = concurrency === 0 ? 0 : Math.max(1, Math.floor(concurrency));

        for (let i = 0; i < effectiveConcurrency; i++) {
            this.workers.push(this.runWorker(run));
        }
        debug(`Started with ${effectiveConcurrency} workers`);
    }

    public async stop(): Promise<void> {
        if (!this.currentRun.isActive) return;
        this.currentRun.isActive = false;
        this.wakeUpAllWorkers();
        const workers = this.workers;
        this.workers = [];
        await Promise.all(workers);
        debug('Stopped');
    }

    public speedUp(sourceName: string): void {
        const state = this.sources.get(sourceName);
        if (state) {
            this.scheduleNow(state);
            this.wakeUpOneWorker();
            debug(`SpeedUp called for ${sourceName}`);
        }
    }

    private scheduleNow(state: SourceState): void {
        state.currentBackoff = state.options.minPollMs;
        state.nextRunAt = Date.now();
        state.scheduleVersion++;
    }

    private resetSchedules(): void {
        this.sources.forEach((state) => this.scheduleNow(state));
    }

    private createPollContext(state: SourceState): PollContext {
        const pollVersion = state.scheduleVersion;
        return {
            setNextRunAt: (runAt: number) => {
                if (!Number.isFinite(runAt)) return;
                if (state.scheduleVersion === pollVersion) {
                    state.currentBackoff = state.options.minPollMs;
                    state.scheduleVersion++;
                } else if (runAt >= state.nextRunAt) {
                    return;
                }
                state.nextRunAt = runAt;
                // Every sleeping worker has to compute its waiting time again.
                this.wakeUpAllWorkers();
            },
        };
    }

    public updateAllSources(options: Partial<SourceOptions>): void {
        for (const state of this.sources.values()) {
            state.options = { ...state.options, ...omitUndefined(options) };
            // From the next poll on. The time of that one stays as it was planned.
            if (options.minPollMs !== undefined && state.currentBackoff > options.minPollMs) {
                state.currentBackoff = options.minPollMs;
            }
            if (options.maxPollMs !== undefined && state.currentBackoff > options.maxPollMs) {
                state.currentBackoff = options.maxPollMs;
            }
        }
        this.wakeUpAllWorkers();
    }

    private async runWorker(run: { isActive: boolean }): Promise<void> {
        while (run.isActive) {
            // When the clock was set back, every planned time is too far away.
            if (Date.now() < this.lastCheckAt) this.resetSchedules();
            const now = Date.now();
            this.lastCheckAt = now;
            let bestSource: SourceState | null = null;
            let minNextRunAt = Infinity;

            for (const state of this.sources.values()) {
                if (state.nextRunAt < minNextRunAt) {
                    minNextRunAt = state.nextRunAt;
                    bestSource = state;
                }
            }

            if (bestSource && minNextRunAt <= now) {
                const state = bestSource;

                // Before the poll, so that the other workers do not ask at the same time. A poll that finds a task calls speedUp().
                this.prolongNextRun(state.name);
                const poll = this.createPollContext(state);

                try {
                    this._activeWorkerCount++;
                    await this.tryRunATask!(state.name, poll);
                } catch (e) {
                    this.onError(e as Error);
                } finally {
                    this._activeWorkerCount--;
                }
            } else {
                let timeToWait = 0;
                if (minNextRunAt === Infinity) {
                    timeToWait = 1000; // no source is registered yet
                } else {
                    timeToWait = Math.max(0, minNextRunAt - now);
                }
                await this.sleep(timeToWait);
            }
        }
    }

    private prolongNextRun(sourceName: string): void {
        const state = this.sources.get(sourceName)!;
        const sleepTime = state.currentBackoff + Math.random() * state.options.jitterMs;
        state.nextRunAt = Date.now() + sleepTime;
        state.scheduleVersion++;
        state.currentBackoff = Math.min(state.currentBackoff * 2, state.options.maxPollMs);
    }

    private sleep(ms: number): Promise<void> {
        return new Promise<void>((resolve) => {
            if (ms <= 0) return resolve();

            let timer: NodeJS.Timeout;
            const wakeUp = () => {
                clearTimeout(timer);
                // Not there any more when wakeUpOneWorker() or wakeUpAllWorkers() has called it.
                const index = this.wakeUpSignals.indexOf(wakeUp);
                if (index !== -1) {
                    this.wakeUpSignals.splice(index, 1);
                }
                resolve();
            };

            this.wakeUpSignals.push(wakeUp);
            timer = setTimeout(wakeUp, ms);
        });
    }

    private wakeUpOneWorker(): void {
        const wakeUp = this.wakeUpSignals.shift();
        if (wakeUp) {
            wakeUp();
        }
    }

    private wakeUpAllWorkers(): void {
        while (this.wakeUpSignals.length > 0) {
            const wakeUp = this.wakeUpSignals.shift();
            if (wakeUp) {
                wakeUp();
            }
        }
    }

    public get activeWorkers(): number {
        return this._activeWorkerCount;
    }
}
