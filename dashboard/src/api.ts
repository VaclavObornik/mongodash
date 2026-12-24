import type {
    GetReactiveTasksResponse,
    GetReactiveTasksRequest,
    RetryReactiveTasksRequest,
    RetryReactiveTasksResponse,
    GetCronTasksRequest,
    GetCronTasksResponse,
    TriggerCronTaskRequest,
    TriggerCronTaskResponse,
    GetInfoResponse
} from '@shared/types';

const getApiBase = () => {
    // A crafted link can start its path with two slashes, and `//name/api` is the address of another host
    let base = window.location.pathname.replace(/^\/+/, '/');
    if (!base.endsWith('/')) {
        base += '/';
    }
    return base + 'api';
};

const API_BASE = getApiBase();

const MAX_ERROR_LENGTH = 300;
const READ_LIMIT_MS = 120_000;

function parseError(body: string): unknown {
    try {
        return JSON.parse(body).error;
    } catch {
        return undefined;
    }
}

/** The API answers with `{ error }`, but a proxy in front of it can answer with anything, such as a whole HTML page. */
function describeError({ status, statusText }: Response, body: string): string {
    const error = parseError(body);
    if (error && typeof error === 'string') return error;
    const line = body.replace(/\s+/g, ' ').trim();
    const text = /^[<{[]/.test(line) ? '' : line;
    const reason = text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text || statusText;
    return `API Error ${status}${reason && `: ${reason}`}`;
}

async function fetchJson<T>(url: string, options: RequestInit): Promise<T> {
    const res = await fetch(API_BASE + url, {
        ...options,
        headers: {
            'Content-Type': 'application/json',
            ...options.headers
        }
    });

    if (!res.ok) {
        throw new Error(describeError(res, await res.text()));
    }

    return res.json().catch((error) => {
        throw error.name === 'SyntaxError' ? new Error('The server did not answer with JSON. Your login may have expired: reload the page.') : error;
    });
}

/** Only for reading. An abort does not undo an action, and the user would click again. */
function readJson<T>(url: string): Promise<T> {
    const signal = AbortSignal.timeout(READ_LIMIT_MS);
    return fetchJson<T>(url, { signal }).catch((error) => {
        throw signal.aborted ? new Error('The server did not answer in 2 minutes.') : error;
    });
}

export const api = {
    reactive: {
        list: (params: GetReactiveTasksRequest) => {
            const query = new URLSearchParams();
            Object.entries(params).forEach(([key, value]) => {
                if (value !== undefined && value !== '') {
                    query.append(key, String(value));
                }
            });
            return readJson<GetReactiveTasksResponse>(`/reactive/list?${query.toString()}`);
        },
        retry: (data: RetryReactiveTasksRequest) => {
            return fetchJson<RetryReactiveTasksResponse>('/reactive/retry', {
                method: 'POST',
                body: JSON.stringify(data)
            });
        }
    },
    cron: {
        list: (params: GetCronTasksRequest) => {
            const query = new URLSearchParams();
            Object.entries(params).forEach(([key, value]) => {
                if (value !== undefined && value !== '') {
                    query.append(key, String(value));
                }
            });
            return readJson<GetCronTasksResponse>(`/cron/list?${query.toString()}`);
        },
        trigger: (data: TriggerCronTaskRequest) => {
            return fetchJson<TriggerCronTaskResponse>('/cron/trigger', {
                method: 'POST',
                body: JSON.stringify(data)
            });
        }
    },
    info: () => {
        return readJson<GetInfoResponse>('/info');
    }
};
