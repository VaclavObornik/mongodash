import { ref } from 'vue';

/**
 * Why a load starts. `query`: the filter or the page changed, so answers to earlier requests no longer count.
 * `refresh`: the same query after an action. `background`: the same query on a timer.
 */
export type LoadReason = 'query' | 'refresh' | 'background';

/** Loads the data of a view. Answers can come in another order than the requests. */
export function useLoader<T>(request: () => Promise<T>, show: (data: T) => void) {
    const loading = ref(false);
    const loadError = ref('');
    let query = 0;
    let running: Promise<void> | null = null;
    let refreshAsked = false;

    async function run(current: number) {
        do {
            refreshAsked = false;
            try {
                const data = await request();
                if (current !== query) return;
                loadError.value = '';
                show(data);
            } catch (err) {
                if (current !== query) return;
                console.error(err);
                loadError.value = (err as Error).message;
            }
        } while (refreshAsked && current === query);
        if (current === query) {
            running = null;
            loading.value = false;
        }
    }

    function load(reason: LoadReason = 'query'): Promise<void> {
        if (running && reason !== 'query') {
            // A request sent before an action must not be the last word. A timer tick can wait for the next one.
            if (reason === 'refresh') refreshAsked = true;
            return running;
        }
        loading.value = true;
        running = run(++query);
        return running;
    }

    return { loading, loadError, load };
}
