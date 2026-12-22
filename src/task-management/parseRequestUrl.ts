export interface ParsedRequestUrl {
    pathname: string;
    query: Record<string, string | string[]>;
}

/**
 * Splits the target of an HTTP request. `new URL()` does not fit here: it resolves
 * `..` segments, reads `//host/path` as a host and throws on a malformed target.
 */
export function parseRequestUrl(url: string): ParsedRequestUrl {
    const [, path = '', search = ''] = /^(?:[a-z][a-z\d+.-]*:\/\/[^/?#]*)?([^?#]*)(\?[^#]*)?/i.exec(url) || [];

    const query: ParsedRequestUrl['query'] = Object.create(null);
    const searchParams = new URLSearchParams(search);
    for (const key of searchParams.keys()) {
        const values = searchParams.getAll(key);
        query[key] = values.length > 1 ? values : values[0];
    }

    return { pathname: path.replace(/\\/g, '/') || '/', query };
}
