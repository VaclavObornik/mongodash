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
    for (const [name, value] of new URLSearchParams(search)) {
        const previous = query[name];
        if (Array.isArray(previous)) previous.push(value);
        else query[name] = previous === undefined ? value : [previous, value];
    }

    return { pathname: path.replace(/\\/g, '/') || '/', query };
}
