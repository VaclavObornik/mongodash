import { computed, ref, watch, type Ref } from 'vue';
import { useRoute, useRouter, type LocationQuery } from 'vue-router';
import { refreshState } from './store';
import { useLoader } from './useLoader';

const PAGE_SIZE = 20;

interface ListOptions<Response> {
    routeName: string;
    readFilters(query: LocationQuery): void;
    writeFilters(): Record<string, string>;
    request(page: { limit: number; skip: number }): Promise<Response>;
    onLoaded?(response: Response): void;
}

export const queryText = (value: LocationQuery[string]): string => [value].flat()[0] ?? '';

function readPage(value: LocationQuery[string]): number {
    const page = Number(queryText(value));
    return Number.isInteger(page) && page > 0 ? page - 1 : 0;
}

/** A table with filters and pages. Every change goes to the URL first, and one watcher of the URL loads the data. */
export function useList<Response extends { items: unknown[]; total: number }>(options: ListOptions<Response>) {
    const route = useRoute();
    const router = useRouter();
    const items = ref([]) as unknown as Ref<Response['items']>;
    const total = ref(0);
    const page = ref(0);
    let requested = '';

    // keep-alive leaves this view running after navigation, when the URL belongs to another view
    const ownsUrl = () => route.name === options.routeName;
    const writeQuery = (): Record<string, string> => {
        const query = { ...options.writeFilters(), page: page.value > 0 ? String(page.value + 1) : '' };
        return Object.fromEntries(Object.entries(query).filter(([, value]) => value));
    };
    const maxPage = computed(() => Math.max(Math.ceil(total.value / PAGE_SIZE) - 1, 0));

    const { loading, loadError, load } = useLoader(
        () => {
            requested = ownsUrl() ? JSON.stringify(writeQuery()) : '';
            return options.request({ limit: PAGE_SIZE, skip: page.value * PAGE_SIZE });
        },
        (response) => {
            total.value = response.total;
            if (page.value > maxPage.value && ownsUrl()) {
                goToPage(maxPage.value);
                return;
            }
            items.value = response.items;
            options.onLoaded?.(response);
        },
    );

    function updateUrl() {
        if (ownsUrl()) router.replace({ query: writeQuery() });
    }

    function goToPage(newPage: number) {
        page.value = Math.min(Math.max(newPage, 0), maxPage.value);
        updateUrl();
    }

    function applyFilters() {
        page.value = 0;
        updateUrl();
    }

    let timer: ReturnType<typeof setTimeout>;
    function applyFiltersSoon() {
        clearTimeout(timer);
        timer = setTimeout(applyFilters, 500);
    }

    watch(
        () => route.query,
        (query) => {
            if (!ownsUrl()) {
                // The data can be old when the user comes back, so the next visit has to load it again.
                requested = '';
                return;
            }
            options.readFilters(query);
            page.value = readPage(query.page);
            updateUrl();
            if (JSON.stringify(writeQuery()) !== requested) load();
        },
        { immediate: true },
    );

    watch(refreshState.trigger, () => load('refresh'));
    watch(refreshState.backgroundTrigger, () => load('background'));

    const paginationInfo = computed(() => {
        if (total.value === 0) return 'Showing 0-0 of 0';
        const start = page.value * PAGE_SIZE + 1;
        return `Showing ${start}-${Math.min(start + PAGE_SIZE - 1, total.value)} of ${total.value}`;
    });

    return { items, total, page, maxPage, paginationInfo, loading, loadError, load, goToPage, applyFilters, applyFiltersSoon };
}
