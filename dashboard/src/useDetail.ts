import { ref, watch, type Ref } from 'vue';
import { refreshState } from './store';
import { useLoader } from './useLoader';

interface SelectableList<Item> {
    items: Ref<Item[]>;
    selected: Ref<string>;
    select(id: string): void;
}

/** The open detail of an item. A link can open an item that is not on the current page, so the detail has its own request. */
export function useDetail<Item extends { _id: unknown }>(
    { items, selected, select }: SelectableList<Item>,
    request: (id: string) => Promise<Item | undefined>,
) {
    const detail = ref() as Ref<Item | undefined>;

    const { loading, loadError, load } = useLoader(
        () => request(selected.value),
        (item) => (detail.value = item),
    );

    watch(
        selected,
        (id) => {
            if (!id) return;
            loadError.value = '';
            detail.value = items.value.find((item) => String(item._id) === id);
            load();
        },
        { immediate: true },
    );
    watch(refreshState.trigger, () => selected.value && load('refresh'));
    watch(refreshState.backgroundTrigger, () => selected.value && load('background'));

    function openFromRow(event: MouseEvent, id: string) {
        const isOtherAction = (event.target as HTMLElement).closest('a, button') || window.getSelection()?.toString();
        if (!isOtherAction) select(id);
    }

    return { detail, detailLoading: loading, detailError: loadError, reloadDetail: () => load('refresh'), openFromRow };
}
