import { computed, ref, watch, type Ref } from 'vue';
import { useRoute, useRouter, type LocationQuery } from 'vue-router';
import { fetchInfo, refreshState } from './store';
import { useLoader } from './useLoader';

const PAGE_SIZE = 20;

export type UrlFilters = Record<string, string>;

interface ListOptions<Response> {
    routeName: string;
    readFilters(query: LocationQuery): void;
    writeFilters(): UrlFilters;
    request(page: { limit: number; skip: number }, filters: UrlFilters): Promise<Response>;
    onLoaded?(response: Response): void;
}

export const withoutBlanks = (filters: UrlFilters): UrlFilters => Object.fromEntries(Object.entries(filters).filter(([, value]) => value));

export const queryText = (value: LocationQuery[string]): string => [value].flat()[0] ?? '';

function readPage(value: LocationQuery[string]): number {
    const page = Number(queryText(value));
    return Number.isInteger(page) && Number.isSafeInteger(page * PAGE_SIZE) && page > 0 ? page - 1 : 0;
}

/** A table with filters and pages. Every change goes to the URL first, and one watcher of the URL loads the data. */
export function useList<Response extends { items: unknown[]; total: number }>(options: ListOptions<Response>) {
    const route = useRoute();
    const router = useRouter();
    const items = ref([]) as unknown as Ref<Response['items']>;
    const total = ref(0);
    const page = ref(0);
    /** What the URL selects. The form can already have more, such as a text that is still being typed. */
    const applied = ref({ filters: {} as UrlFilters, page: 0 });
    /** The item whose detail is open. It is in the URL, but it does not change the list. */
    const selected = ref('');
    let requested = '';
    let asked = '';
    const shown = ref('');
    /** True while the rows belong to another filter or page than the URL, so a button of a row would act on the wrong list. */
    const isStale = computed(() => JSON.stringify(applied.value) !== shown.value);

    // keep-alive leaves this view running after navigation, when the URL belongs to another view
    const ownsUrl = () => route.name === options.routeName;
    const writeQuery = () => {
        const filters = withoutBlanks(options.writeFilters());
        const isNewFilter = JSON.stringify(filters) !== JSON.stringify(applied.value.filters);
        return isNewFilter || page.value === 0 ? filters : { ...filters, page: String(page.value + 1) };
    };
    const maxPage = computed(() => Math.max(Math.ceil(total.value / PAGE_SIZE) - 1, 0));

    const { loading, loadError, load } = useLoader(
        () => {
            asked = JSON.stringify(applied.value);
            requested = ownsUrl() ? asked : '';
            return options.request({ limit: PAGE_SIZE, skip: applied.value.page * PAGE_SIZE }, applied.value.filters);
        },
        (response) => {
            // A page change that is on its way to the URL loads its own data.
            if (page.value !== applied.value.page) return;
            total.value = response.total;
            if (page.value > maxPage.value && ownsUrl()) {
                goToPage(maxPage.value);
                return;
            }
            items.value = response.items;
            shown.value = asked;
            options.onLoaded?.(response);
        },
    );

    const linkTo = (id: string) => ({ query: { ...writeQuery(), ...(id && { detail: id }) } });

    function updateUrl() {
        if (ownsUrl()) router.replace(linkTo(selected.value));
    }

    function select(id: string) {
        selected.value = id;
        updateUrl();
    }

    function goToPage(newPage: number) {
        // Before the first answer the number of pages is not known, but a linked page can still be left backwards.
        page.value = Math.min(Math.max(newPage, 0), Math.max(maxPage.value, page.value));
        updateUrl();
    }

    let timer: ReturnType<typeof setTimeout>;
    function applyFiltersSoon() {
        clearTimeout(timer);
        timer = setTimeout(updateUrl, 500);
    }

    watch(
        () => route.query,
        (query) => {
            if (!ownsUrl()) {
                // The data can be old when the user comes back, so the next visit has to load it again.
                requested = '';
                selected.value = '';
                return;
            }
            options.readFilters(query);
            page.value = readPage(query.page);
            applied.value = { filters: withoutBlanks(options.writeFilters()), page: page.value };
            selected.value = queryText(query.detail);
            updateUrl();
            if (JSON.stringify(applied.value) !== requested) {
                load();
                fetchInfo();
            }
        },
        { immediate: true },
    );

    watch(refreshState.trigger, () => ownsUrl() && load('refresh'));
    watch(refreshState.backgroundTrigger, () => ownsUrl() && load('background'));

    const paginationInfo = computed(() => {
        if (total.value === 0) return 'Showing 0-0 of 0';
        const start = page.value * PAGE_SIZE + 1;
        return `Showing ${start}-${Math.min(start + PAGE_SIZE - 1, total.value)} of ${total.value}`;
    });

    return {
        items,
        total,
        page,
        maxPage,
        paginationInfo,
        loading,
        loadError,
        isStale,
        load,
        goToPage,
        applyFilters: updateUrl,
        applyFiltersSoon,
        selected,
        select,
        linkTo,
    };
}
