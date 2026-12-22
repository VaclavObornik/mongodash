import * as fs from 'fs';
import { IncomingMessage, ServerResponse } from 'http';
import * as path from 'path';
import { clientError } from '../clientError';
import { onError } from '../OnError';
import { _scheduler as defaultScheduler, ReactiveTaskScheduler } from '../reactiveTasks/index';
import { buildRetryQuery, OperationalTaskController, parseFlag } from './OperationalTaskController';
import { parseRequestUrl } from './parseRequestUrl';
import { RetryReactiveTasksRequest } from './types';

const mimeTypes: Record<string, string> = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
};

export interface ServeDashboardOptions {
    /** Directory with the dashboard files. Needed when your application is bundled. Default: `dist/dashboard` of this package. */
    dashboardPath?: string;
    scheduler?: ReactiveTaskScheduler;
}

/**
 * Serve the mongodash dashboard.
 * Framework-agnostic: Works with Express, Koa, or native Node.js http.
 * Returns true if the request was handled.
 */
export async function serveDashboard(req: IncomingMessage, res: ServerResponse, options: ServeDashboardOptions = {}): Promise<boolean> {
    const scheduler = options.scheduler || defaultScheduler;
    const controller = new OperationalTaskController(scheduler);

    const { pathname, query } = parseRequestUrl(req.url || '');
    const requestMethod = (req.method || 'GET').toUpperCase();
    const method = requestMethod === 'HEAD' ? 'GET' : requestMethod;

    // 1. Handle API Requests
    // We look for /api/ in the path. This supports mounting with prefixes.
    const apiIndex = pathname.lastIndexOf('/api/');
    if (apiIndex !== -1) {
        const apiPath = pathname.substring(apiIndex); // e.g. /api/reactive/list

        try {
            if (method === 'GET' && apiPath === '/api/reactive/list') {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const result = await controller.getReactiveTasks(query as Record<string, any>);
                return sendJson(res, result);
            }

            if (method === 'POST' && apiPath === '/api/reactive/retry') {
                refuseForgedRequest(req, res);
                const body = await getBody(req);
                requireKnownFields(body);
                requireFilterOrAll(scheduler, body);
                const result = await controller.retryReactiveTasks(body);
                return sendJson(res, result);
            }

            if (method === 'GET' && apiPath === '/api/cron/list') {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const result = await controller.getCronTasks(query as Record<string, any>);
                return sendJson(res, result);
            }

            if (method === 'POST' && apiPath === '/api/cron/trigger') {
                refuseForgedRequest(req, res);
                const body = await getBody(req);
                const result = await controller.triggerCronTask(body as { taskId: string });
                return sendJson(res, result);
            }

            if (method === 'GET' && apiPath === '/api/info') {
                const result = await controller.getInfo();
                return sendJson(res, result);
            }

            // If it matched /api/ but no handler, we continue to check for static files
            // (e.g. if the base path itself contains /api/)
            // return false;
        } catch (err) {
            return sendError(res, err);
        }
    }

    if (method === 'GET') {
        const dashboardPath = options.dashboardPath || (await getDefaultDashboardPath());
        const file = dashboardPath && (await findDashboardFile(path.resolve(dashboardPath), pathname));
        if (file) return pipeFile(res, file);
        if (isPage(pathname)) reportMissingFiles(dashboardPath);
    }

    return false;
}

/** Files deeper in the dashboard directory are not found. Without a limit, a long URL means thousands of lookups. */
const MAX_FILE_DEPTH = 8;

const isFile = (filePath: string): Promise<boolean> =>
    fs.promises.stat(filePath).then(
        (stats) => stats.isFile(),
        () => false,
    );

const isPage = (pathname: string): boolean => pathname.endsWith('/') || !pathname.slice(pathname.lastIndexOf('/') + 1).includes('.');

/** The mount path is not known, so the file is looked up by the end of the URL, from the longest match. */
async function findDashboardFile(root: string, pathname: string): Promise<string | undefined> {
    const pathParts = pathname.split('/').filter(Boolean);

    // `parseRequestUrl` keeps `..` segments, so such a path could leave the root.
    if (!pathParts.includes('..')) {
        const tail = pathParts.slice(-MAX_FILE_DEPTH);
        for (let i = 0; i < tail.length; i++) {
            const filePath = path.resolve(root, tail.slice(i).join('/'));
            if (filePath.startsWith(root + path.sep) && (await isFile(filePath))) return filePath;
        }
    }

    const index = path.join(root, 'index.html');
    return isPage(pathname) && (await isFile(index)) ? index : undefined;
}

let missingFilesReported = false;

function reportMissingFiles(dashboardPath: string | undefined): void {
    if (missingFilesReported) return;
    missingFilesReported = true;
    onError(
        new Error(
            `serveDashboard found no dashboard files${dashboardPath ? ` in "${dashboardPath}"` : ''}, so it answers only API requests. ` +
                'If your application is bundled, copy the directory "node_modules/mongodash/dist/dashboard" and set its path in the "dashboardPath" option. ' +
                'See https://vaclavobornik.github.io/mongodash/dashboard#bundled-applications',
        ),
    );
}

/** The CORS middleware of the application has already set the header when it runs before the dashboard. */
function isOriginAllowed(req: IncomingMessage, res: ServerResponse): boolean {
    const allowed = res.getHeader('Access-Control-Allow-Origin');
    return allowed === '*' || (allowed !== undefined && allowed === req.headers.origin);
}

/**
 * A page on another site can send a POST with the user's cookies or VPN access, but a JSON one only if the application
 * answers the CORS preflight. `Origin` is not compared with `Host`, because a reverse proxy may change `Host`.
 */
function refuseForgedRequest(req: IncomingMessage, res: ServerResponse): void {
    if (req.headers['sec-fetch-site'] === 'cross-site' && !isOriginAllowed(req, res)) {
        throw clientError(403, 'Requests from another site are not allowed');
    }
    const mediaType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
        throw clientError(415, 'Send the body as JSON with the header "Content-Type: application/json"');
    }
}

const retryFields: Record<keyof RetryReactiveTasksRequest, true> = {
    task: true,
    collection: true,
    status: true,
    errorMessage: true,
    hasError: true,
    sourceDocId: true,
    _id: true,
    all: true,
};

/** An ignored field, such as a misspelled filter, would retry more tasks than requested. */
function requireKnownFields(body: RetryReactiveTasksRequest): void {
    const known = Object.keys(retryFields);
    const unknown = Object.keys(body).filter((field) => !known.includes(field));
    if (unknown.length > 0) {
        throw clientError(400, `Unknown field: ${unknown.join(', ')}. Use only: ${known.join(', ')}`);
    }
}

/** Only for HTTP: in code, `retryReactiveTasks({})` is already an explicit way to retry everything. */
function requireFilterOrAll(scheduler: ReactiveTaskScheduler, body: RetryReactiveTasksRequest): void {
    const all = parseFlag('all', body.all);
    const hasFilter = Object.keys(buildRetryQuery(scheduler, body)).length > 0;
    if (all && hasFilter) {
        throw clientError(400, 'Send either a filter or "all": true, not both');
    }
    if (!all && !hasFilter) {
        throw clientError(400, 'The filter is empty. To retry every reactive task, including the completed ones, send {"all": true}');
    }
}

function parseBody(text: string): Record<string, unknown> {
    try {
        const body = text ? JSON.parse(text) : {};
        if (body === null) throw new Error('null body');
        return body;
    } catch {
        throw clientError(400, 'Invalid JSON body');
    }
}

/**
 * In Express 4, a parser for another content type sets `req.body` to `{}` and does not read the request.
 * A request that was read to its end and had no bytes is not such a case.
 */
const isLeftUnread = (req: IncomingMessage, body: unknown): boolean =>
    typeof body === 'object' && body !== null && Object.keys(body).length === 0 && req.readableDidRead === false && !req.readableEnded;

async function getBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    // Set by a body parser of the application. A falsy value also means that the request was read.
    const { body } = req as { body?: unknown };
    if (typeof body === 'string' || Buffer.isBuffer(body)) return parseBody(body.toString());
    if (body !== undefined && !isLeftUnread(req, body)) return (body || {}) as Record<string, unknown>;

    // The events below were already emitted for such a request, so waiting for them would never end.
    if (req.readableEnded) {
        throw new Error(
            'The request body was read before serveDashboard was called, but it is not in "req.body". ' +
                'With Koa, copy it from "ctx.request.body", as in https://vaclavobornik.github.io/mongodash/dashboard#koa',
        );
    }
    const aborted = () => clientError(400, 'Request aborted before the body was received');
    if (req.destroyed) throw aborted();

    return new Promise((resolve, reject) => {
        // Cap the buffered body. Without a limit an attacker (the dashboard has
        // no built-in auth) can stream an unbounded body and exhaust the heap,
        // OOM-killing the whole host application.
        const maxBodyBytes = 1_000_000; // 1 MB
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;

        req.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buf.length;
            if (size > maxBodyBytes) {
                settled = true;
                chunks.length = 0; // release what we buffered
                // Pause rather than destroy: destroying here would tear down the
                // socket before the caller can write the 413 response. Node
                // closes the connection itself once we reply without having
                // consumed the request.
                req.pause();
                reject(clientError(413, 'Request body too large'));
                return;
            }
            chunks.push(buf);
        });
        req.on('end', () => {
            if (settled) return;
            settled = true;
            try {
                resolve(parseBody(Buffer.concat(chunks).toString('utf8')));
            } catch (err) {
                reject(err);
            }
        });
        req.on('error', (err: NodeJS.ErrnoException) => {
            if (settled) return;
            settled = true;
            reject(err.code === 'ECONNRESET' ? aborted() : err);
        });
        // A client abort emits neither 'end' nor (reliably) 'error'; without
        // this the promise stays pending and the request handler leaks.
        req.on('close', () => {
            if (settled) return;
            settled = true;
            reject(aborted());
        });
    });
}

function setCommonHeaders(res: ServerResponse, contentType: string): void {
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
}

const isHeadRequest = (res: ServerResponse): boolean => res.req?.method === 'HEAD';

function sendJson(res: ServerResponse, data: unknown, statusCode = 200): boolean {
    const body = JSON.stringify(data);
    res.statusCode = statusCode;
    setCommonHeaders(res, 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(isHeadRequest(res) ? undefined : body);
    return true;
}

function sendError(res: ServerResponse, err: unknown): boolean {
    const statusCode = (err as { statusCode?: unknown })?.statusCode;
    const isClientError = err instanceof Error && typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500;
    if (!isClientError) {
        onError(err as Error);
    }
    return sendJson(res, { error: isClientError ? err.message : 'Internal server error' }, isClientError ? statusCode : 500);
}

function pipeFile(res: ServerResponse, filePath: string): boolean {
    res.statusCode = 200;
    setCommonHeaders(res, mimeTypes[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
    if (!res.hasHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-cache');
    if (isHeadRequest(res)) {
        res.end();
        return true;
    }
    if (res.destroyed) return true;

    const stream = fs.createReadStream(filePath);
    // `pipe` leaves the file open when the client disconnects.
    res.once('close', () => stream.destroy());
    // .pipe() does not forward source errors; an unhandled 'error' on the read
    // stream (EMFILE, file removed after statSync, EACCES) would otherwise throw
    // an uncaughtException and crash the whole process.
    stream.on('error', () => {
        if (res.headersSent) {
            // Part of the body is already on the wire; ending cleanly here would
            // present a truncated file as a complete one. Destroy so the client
            // sees the transfer fail.
            res.destroy();
            return;
        }
        res.statusCode = 500;
        res.end();
    });
    stream.pipe(res);
    return true;
}

const PAGE_TITLE = '<title>Mongodash Task Management</title>';

const isShippedDashboard = (directory: string): Promise<boolean> =>
    fs.promises.readFile(path.join(directory, 'index.html'), 'utf8').then(
        (page) => page.includes(PAGE_TITLE),
        () => false,
    );

/** In a bundle, `__dirname` is the directory of the bundle, so the same relative path can lead to files of the application. */
async function findDefaultDashboardPath(): Promise<string | undefined> {
    // An ES module bundle has no `__dirname`.
    if (typeof __dirname === 'undefined') return undefined;

    // The first is for `src/task-management`, the second for `dist/lib/task-management`.
    for (const relativePath of ['../../dist/dashboard', '../../dashboard']) {
        const directory = path.resolve(__dirname, relativePath);
        if (await isShippedDashboard(directory)) return directory;
    }
    return undefined;
}

let defaultDashboardPath: Promise<string | undefined> | undefined;

/** The search runs once, also when it finds nothing: the files of a deployed application do not change. */
function getDefaultDashboardPath(): Promise<string | undefined> {
    if (!defaultDashboardPath) defaultDashboardPath = findDefaultDashboardPath();
    return defaultDashboardPath;
}
