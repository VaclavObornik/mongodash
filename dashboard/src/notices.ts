import { ref } from 'vue';

export interface Notice {
    id: number;
    kind: 'success' | 'error';
    text: string;
}

const SUCCESS_DURATION_MS = 6000;
// So many of the longest notices fit in the window
const MAX_NOTICES = 3;

export const notices = ref<Notice[]>([]);
let lastId = 0;

export function dismissNotice(id: number) {
    notices.value = notices.value.filter((notice) => notice.id !== id);
}

export function dismissAllNotices() {
    notices.value = [];
}

function addNotice(kind: Notice['kind'], text: string): number {
    const id = ++lastId;
    // A repeated error replaces the old one, so that a broken server does not fill the page
    notices.value = [...notices.value.filter((notice) => notice.text !== text), { id, kind, text }].slice(-MAX_NOTICES);
    return id;
}

export function showSuccess(text: string) {
    const id = addNotice('success', text);
    setTimeout(() => dismissNotice(id), SUCCESS_DURATION_MS);
}

export function showError(action: string, error: unknown) {
    console.error(error);
    addNotice('error', `${action}: ${(error as Error).message}`);
}
