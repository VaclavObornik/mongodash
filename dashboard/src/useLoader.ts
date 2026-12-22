import { ref } from 'vue';

/** Loads the data of a view. Answers can come in another order than the requests, so an older one never replaces a newer one. */
export function useLoader<T>(request: () => Promise<T>, show: (data: T) => void) {
    const loading = ref(false);
    const loadError = ref('');
    let lastRequested = 0;
    let lastShown = 0;

    async function load() {
        const current = ++lastRequested;
        loading.value = true;
        try {
            const data = await request();
            if (current < lastShown) return;
            lastShown = current;
            loadError.value = '';
            show(data);
        } catch (err) {
            if (current < lastShown) return;
            lastShown = current;
            console.error(err);
            loadError.value = (err as Error).message;
        } finally {
            if (current === lastRequested) loading.value = false;
        }
    }

    return { loading, loadError, load };
}
