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

    // Default dashboard path: inside dist/dashboard of the package
    // When running from src..., it might be elsewhere, but we assume it's integrated.
    // __dirname is .../src/task-management
    let dashboardPath = options.dashboardPath;
    if (!dashboardPath) {
        dashboardPath = getResolvedDashboardPath();
    }

    const { pathname, query } = parseRequestUrl(req.url || '');
    const method = (req.method || 'GET').toUpperCase();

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

    // 2. Handle Static Files
    if (method === 'GET' && fs.existsSync(dashboardPath)) {
        // We need to decide which part of pathname is the file.
        // If mounted at /dash, pathname might be /dash/assets/log.png
        // We try to find the file from the end of the pathname.
        // Brute force: try suffixes? No, too slow.
        // Better: The dashboard is a single-file build or limited assets.
        // We can check if the pathname (or parts of it) exist in dashboardPath.

        const pathParts = pathname.split('/').filter(Boolean);
        const root = path.resolve(dashboardPath);
        // Reject path-traversal attempts outright: `parseRequestUrl` does not normalize
        // `..` segments, so without this a request like
        // `/dashboard/../../../../etc/passwd` would escape the dashboard root and
        // disclose arbitrary process-readable files.
        if (!pathParts.includes('..')) {
            // Try suffixes from longest to shortest
            for (let i = 0; i < pathParts.length; i++) {
                const potentialFile = pathParts.slice(i).join('/');
                const filePath = path.resolve(root, potentialFile);
                // Defense in depth: the resolved path must stay inside the root.
                if (filePath !== root && !filePath.startsWith(root + path.sep)) {
                    continue;
                }
                if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
                    return pipeFile(res, filePath);
                }
            }
        }

        // 3. SPA Fallback
        // If it's a GET request and no file found, and it looks like a dashboard route (no extension)
        const lastPart = pathParts[pathParts.length - 1] || '';
        if (!lastPart.includes('.') || pathname.endsWith('/')) {
            const indexPath = path.join(dashboardPath, 'index.html');
            if (fs.existsSync(indexPath)) {
                return pipeFile(res, indexPath);
            }
        }
    }

    return false;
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

async function getBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    // If body is already parsed (Express/Koa with body-parser). Checked against
    // undefined: a falsy parsed body still means the stream is consumed, and
    // attaching listeners to it would wait forever.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((req as any).body !== undefined) return (req as any).body || {};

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
                const text = Buffer.concat(chunks).toString('utf8');
                const body = text ? JSON.parse(text) : {};
                if (body === null) throw new Error('null body');
                resolve(body);
            } catch {
                reject(clientError(400, 'Invalid JSON body'));
            }
        });
        const aborted = () => clientError(400, 'Request aborted before the body was received');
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sendJson(res: ServerResponse, data: any): boolean {
    if (!res.headersSent) {
        res.statusCode = 200;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(data));
    return true;
}

function sendError(res: ServerResponse, err: unknown): boolean {
    const statusCode = (err as { statusCode?: unknown })?.statusCode;
    const isClientError = err instanceof Error && typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500;
    if (!isClientError) {
        onError(err as Error);
    }
    res.statusCode = isClientError ? statusCode : 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: isClientError ? err.message : 'Internal server error' }));
    return true;
}

function pipeFile(res: ServerResponse, filePath: string): boolean {
    if (!res.headersSent) {
        res.statusCode = 200;
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = mimeTypes[ext] || 'application/octet-stream';
    res.setHeader('Content-Type', mime);
    const stream = fs.createReadStream(filePath);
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

let cachedDashboardPath: string | undefined;

function getResolvedDashboardPath(): string {
    if (cachedDashboardPath) return cachedDashboardPath;

    // In development (ts-node from src), __dirname is src/task-management.
    // We want ../../dist/dashboard.
    const devPath = path.resolve(__dirname, '../../dist/dashboard');

    // In production (compiled JS in dist/lib), __dirname is dist/lib/task-management.
    // ../../dist/dashboard would resolve to dist/dist/dashboard, which is wrong.
    // We want ../../dashboard (which resolves to dist/dashboard).

    if (fs.existsSync(devPath)) {
        cachedDashboardPath = devPath;
    } else {
        cachedDashboardPath = path.resolve(__dirname, '../../dashboard');
    }
    return cachedDashboardPath;
}
