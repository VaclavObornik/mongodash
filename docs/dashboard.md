# Mongodash Dashboard

The dashboard is a web page that shows your reactive and cron tasks. It is a part of the package, and it works with Express, Koa, Fastify and the plain `http` server of Node.js. With it you can:

- see which tasks wait, run, are completed or have failed
- read the error messages and the last runs of a task
- retry reactive tasks, one by one or many at once
- run a cron task at once

You see only the tasks that are registered **in the process that answers the request**. If you put the dashboard into a separate admin app, register the same tasks there. To run none of them there, do not call `startReactiveTasks()`, and set [`runCronTasks: false`](./cron-tasks.md#initialization-options-optional) in `init`. You can still retry and trigger tasks from there: the other processes run them.

## What the Page Shows

![The list of reactive tasks in the dashboard](./assets/dashboard.png)

### Sidebar

- **Reactive tasks**, grouped by their source collection. The numbers count the records of each task that are pending, processing, completed and failed. The orange number counts the records that have a last error now. They can still wait for the next attempt. A tooltip names every number.
- **Cron tasks**, with the time of their next run.

The numbers are from the last load. The page loads them again when you change the filter, the page or the view, a few times after an action, with the button **Refresh**, and with **Auto Refresh**, which is off by default.

In a window narrower than 768 px the sidebar is hidden. The button **Show the tasks** opens it.

### Reactive Tasks

- **Filters**: Click a task or a collection in the sidebar, or use the filters in the head of the table. The status `processing` includes the tasks that will run again after the current run.
- **Search by id** (Source Doc ID): It finds the tasks of one source document. Write the id as the table shows it: a text, an ObjectId, a UUID, a date or a number. Other ids, such as objects, are not found this way.
- **Search in the errors**: This is a plain text search. It ignores upper and lower case.
- **Details**: Click a row, or press Enter on its Source Doc ID. You see the whole task with its last error and its last runs, the newest first. Press Esc to close the details.
- **Retry now**: Runs this one task again. The button is also in the details.
- **Retry Matching**: Runs all tasks again that the filters show, on all pages. Before it starts, you see the filters and the number of tasks.
- **Retry All**: Replaces **Retry Matching** when no filter is set. It runs every reactive task again, including the completed ones.

The filters, the page and the open task are in the URL, so you can share a link to them.

### Cron Tasks

- **Search by id**: This is a plain text search. It ignores upper and lower case.
- **Details**: Click a row, or press Enter on its ID. You see the last five runs, the newest first, each with its duration and full error. A run with "no result" has started, but its process ended or lost its lock before it stored the result.
- **Run Now**: Runs the task at once, whatever its schedule says. The button is also in the details.

### What a Retry Does

The task gets the status `pending` and is due at once. The instance that answers the dashboard starts it right away, other instances within [about 10 seconds](./reactive-tasks/core-concepts.md#when-a-task-starts). A task that runs at the moment runs once more after this run.

The task has [all its attempts again](./reactive-tasks/policy-retry.md#retrying-a-failed-task-by-hand). The last error and the last runs stay visible.

## Integration

> [!WARNING]
> **`serveDashboard` has no login of its own.** Anyone who can open its URL can read your task data and error messages, retry every reactive task and run every cron task. Always put it behind the login check of your application, as in the examples below.

You can mount the dashboard on any route in your application. `serveDashboard` answers the requests for the page and for its API. It returns `true` when it has answered the request. If your application has already answered it, for example in a timeout middleware, `serveDashboard` leaves the answer alone and also returns `true`.

In the examples, `./auth` is your own code. The page sends no token, so your check must work with something that the browser sends itself: a session cookie, HTTP Basic auth or a client certificate. A proxy in front of your application can do the check too. With TypeScript older than 6, the default imports need `esModuleInterop`.

### Express
```typescript
import express from 'express';
import { serveDashboard } from 'mongodash';
import { requireAdmin } from './auth';

const app = express();

app.use('/dashboard', requireAdmin, async (req, res, next) => {
    // Check if Mongodash handled the request
    const handled = await serveDashboard(req, res);
    if (!handled) {
        next();
    }
});

app.listen(3000);
```

### Koa
```typescript
import Koa from 'koa';
import { serveDashboard } from 'mongodash';
import { requireAdmin } from './auth';

const app = new Koa();

app.use(async (ctx, next) => {
    if (!ctx.path.startsWith('/dashboard')) return next();

    await requireAdmin(ctx, async () => {
        // A body parser keeps the body only in ctx.request, so pass it on
        const { body } = ctx.request as { body?: unknown };
        Object.assign(ctx.req, { body });

        // Koa's ctx.req and ctx.res are the native Node.js objects
        const handled = await serveDashboard(ctx.req, ctx.res);
        if (handled) {
            // Without this, Koa sends its own response instead
            ctx.respond = false;
        } else {
            await next();
        }
    });
});

app.listen(3000);
```

### Fastify
```typescript
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { serveDashboard } from 'mongodash';
import { requireAdmin } from './auth';

const app = Fastify();

async function dashboard(request: FastifyRequest, reply: FastifyReply) {
    // Fastify has already read the body, so pass it on
    Object.assign(request.raw, { body: request.body });

    const handled = await serveDashboard(request.raw, reply.raw);
    // Without hijack(), Fastify sends its own empty response instead
    return handled ? reply.hijack() : reply.callNotFound();
}

app.all('/dashboard', { preHandler: requireAdmin }, dashboard);
app.all('/dashboard/*', { preHandler: requireAdmin }, dashboard);

await app.listen({ port: 3000 });
```

Headers that you or a plugin set on `reply`, for example for CORS, do not reach the dashboard. Set them on `reply.raw`.

### Native HTTP
```typescript
import * as http from 'http';
import { serveDashboard } from 'mongodash';
import { isAdmin } from './auth';

const server = http.createServer(async (req, res) => {
    // Mount at /dashboard
    if (req.url?.startsWith('/dashboard')) {
        if (!(await isAdmin(req))) {
            res.statusCode = 401;
            res.end('Unauthorized');
            return;
        }

        const handled = await serveDashboard(req, res);
        if (handled) return;
    }

    res.statusCode = 404;
    res.end('Not Found');
});

server.listen(3000);
```

### Body Parsers

A body parser can run before the dashboard, but it is not needed. The dashboard uses the parsed body from `req.body`, where `express.json()` puts it. If your framework keeps the body somewhere else, copy it to `req.body` of the native request, as in the examples for Koa and Fastify. If the body was read and `req.body` is missing, the dashboard answers `500`, and your [`onError`](./error-handling.md#onerror) handler gets an error that says so.

### API Without the UI

If you have your own UI, or want only the HTTP API for your scripts, set `ui: false`:

```typescript
app.use('/tasks', requireAdmin, async (req, res, next) => {
    const handled = await serveDashboard(req, res, { ui: false });
    if (!handled) {
        next();
    }
});
```

The API works the same as with the UI. For any other request, `serveDashboard` returns `false`, so your application can answer it.

The package also exports the class `OperationalTaskController`, which does the work behind the API. Prefer the HTTP API. If you call the class directly, you lose the checks that belong to HTTP requests: the [rules for requests from other sites](#requests-from-other-sites), the refusal of unknown fields and the refusal of a retry without a filter.

### OpenAPI Document

The package contains an [OpenAPI 3.1](https://spec.openapis.org/oas/v3.1.0) document of the HTTP API: `node_modules/mongodash/dist/openapi.json`. It describes every request, every field, every answer and every error. Use it to generate a client, to show the API in a tool such as Swagger UI, or to tell an AI agent how to call the API.

The build generates it from the same definition that checks the requests, so it always fits the installed version. It is a part of the public API of Mongodash. The list of tasks returns only the documented fields. A stored task record also has internal fields, which can change at any time.

The paths in the document start after your mount path. Set the server variable `mountPath` to it, for example `/dashboard`. To read the file in your code:

```typescript
import { readFileSync } from 'node:fs';

const file = new URL('../openapi.json', import.meta.resolve('mongodash'));
const openApiDocument = JSON.parse(readFileSync(file, 'utf8'));
```

In CommonJS, the file is `path.join(path.dirname(require.resolve('mongodash')), '../openapi.json')`.

### Bundled Applications

The dashboard page is a file in the package, in `node_modules/mongodash/dist/dashboard`. Bundlers such as esbuild, webpack or Rollup do not copy it. Then the API works, but the page is not found, and your [`onError`](./error-handling.md#onerror) handler gets one error about it. You can fix it in two ways:

- Keep `mongodash` out of the bundle, for example with `esbuild --external:mongodash`, and install it in production.
- Copy the directory next to your bundle and set its path in the `dashboardPath` option:

```bash
cp -R node_modules/mongodash/dist/dashboard dist/mongodash-dashboard
```

```typescript
const dashboardPath = path.join(__dirname, 'mongodash-dashboard');
const handled = await serveDashboard(req, res, { dashboardPath });
```

In an ES module, use `import.meta.dirname` instead of `__dirname`. Every user of the dashboard can download any file in this directory, so keep nothing else there.

### Content Security Policy

The page is one HTML file with its script and styles inside. A policy with `script-src 'self'`, which is the default of [helmet](https://helmetjs.github.io/), blocks the script and the page stays blank. The dashboard needs this policy:

```
default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:
```

Set it only for the dashboard path. With helmet in Express, add this line before the dashboard, after your general `app.use(helmet())`:

```typescript
app.use('/dashboard', helmet({ contentSecurityPolicy: { directives: { scriptSrc: ["'self'", "'unsafe-inline'"] } } }));
```

If you cannot use `'unsafe-inline'`, allow the script by its hash (`'sha256-...'`). The browser console shows the hash when it blocks the script. The hash changes with new versions of Mongodash.

### Embedding in Another Page

A page on another site could show the dashboard in an invisible `<iframe>` and make your logged-in user click a button in it, for example **Retry All** (clickjacking). The [rules for requests from other sites](#requests-from-other-sites) do not stop this, because the click happens in the dashboard itself. So by default, only a page on the same origin can embed the dashboard: every response has the header `X-Frame-Options: SAMEORIGIN`.

To embed it in a page on another origin, list that origin in the `frameAncestors` option. This example lets an admin page on another subdomain show the dashboard:

```typescript
app.use('/dashboard', requireAdmin, async (req, res, next) => {
    const handled = await serveDashboard(req, res, { frameAncestors: ['https://admin.example.com'] });
    if (!handled) {
        next();
    }
});
```

```html
<!-- https://admin.example.com -->
<iframe src="https://api.example.com/dashboard" allow="clipboard-write"></iframe>
```

Without `allow="clipboard-write"`, a browser such as Chrome blocks the button that copies an id.

| `frameAncestors` | Pages that can embed the dashboard |
| --- | --- |
| not set, or `[]` | only the same origin |
| `['https://admin.example.com']` | the same origin and the listed origins. `https://*.example.com` means every subdomain, `http://localhost:*` means every port |
| `'any'` | every page. Then nothing protects your users against clickjacking |

An origin has only a scheme, a host and a port, without a path or a slash at the end. With any other value, the page answers `500`, and your [`onError`](./error-handling.md#onerror) handler gets one error that names the value, at the first request. The API keeps working, and only the same origin can embed its answers. So open the dashboard once after you change this option.

The login cookie works in the frame when both pages are on the same site, such as `admin.example.com` and `api.example.com`. For a page on a completely different site, the cookie also needs `SameSite=None; Secure`, and some browsers block such cookies anyway.

If your application sets its own rule before it calls `serveDashboard`, **that rule wins** and the dashboard ignores the option. A rule is the header `X-Frame-Options`, or a `Content-Security-Policy` with `frame-ancestors`. By default, `helmet()` sets both, so with helmet, allow your admin page in helmet instead:

```typescript
app.use('/dashboard', helmet({
    frameguard: false,
    contentSecurityPolicy: { directives: { scriptSrc: ["'self'", "'unsafe-inline'"], frameAncestors: ["'self'", 'https://admin.example.com'] } },
}));
```

A `Content-Security-Policy` of your application without `frame-ancestors` stays as it is. The dashboard sends its rule next to it, as a second policy.

### Other Headers

Every response has `X-Content-Type-Options: nosniff`. API responses have `Cache-Control: no-store`. Files have `Cache-Control: no-cache`, unless your application sets another value.

### API Errors

When a request is not valid, the dashboard API answers with a `4xx` status and a message that says what is wrong. For any other error it answers `500` with the message `Internal server error`. The original error goes to your [`onError`](./error-handling.md#onerror) handler.

### Requests From Other Sites

Two requests change something: `POST <mount path>/api/reactive/retry` and `POST <mount path>/api/cron/trigger`. A page on another site must not be able to send them for your logged-in user, so they have two rules:

- The body is JSON and the request has the header `Content-Type: application/json`. Anything else gets a `415`.
- A request that the browser marks as sent from another site (`Sec-Fetch-Site: cross-site`) gets a `403`, unless your application allows the origin of that page with CORS. For that, the header `Access-Control-Allow-Origin` must be on `res` before you call `serveDashboard`, and it must name exactly this origin. `*` does not count: it says that any page may read the answer, not that any page may change your tasks.

| Sender | Result |
| --- | --- |
| The dashboard itself, also behind a reverse proxy or under a sub-path | works |
| A script or a server (`curl`, `fetch` in Node.js) with the JSON header | works |
| Your own page on another subdomain or port of the same site | works if your application allows that origin with CORS |
| A page on another site whose exact origin your application allows with CORS before it calls `serveDashboard` | works |
| Any other page on another site, also when only a reverse proxy adds the CORS headers | `403` |
| Anyone without the JSON header, such as an HTML form | `415`, or `403` from another site |

```bash
curl -X POST https://example.com/dashboard/api/reactive/retry \
    -H 'Content-Type: application/json' \
    -d '{ "status": "failed" }'
```

To allow your own page on another origin, use CORS for the dashboard path. The CORS middleware must run before the dashboard and before your login check, because the browser asks for permission without the login:

```typescript
app.use('/dashboard', cors({ origin: 'https://admin.example.com', credentials: true }), requireAdmin, async (req, res, next) => {
    const handled = await serveDashboard(req, res);
    if (!handled) {
        next();
    }
});
```

If a reverse proxy adds the CORS headers, `serveDashboard` cannot see them and refuses the two requests from another site. Set the header in your application too, before the dashboard. Then remove it from the proxy for the two POST requests of this path, because browsers refuse an answer that has the header twice. If the proxy answers the `OPTIONS` preflight itself, keep the header on that answer:

```typescript
res.setHeader('Access-Control-Allow-Origin', 'https://admin.example.com');
```

Do not use `cors()` without options for the dashboard. Any page could read your tasks, and over plain HTTP also change them, because browsers send `Sec-Fetch-Site` only over HTTPS and to `localhost`.

These rules do not replace the login check of your application. Only the login check protects a dashboard in a private network against DNS rebinding, where a page on another site makes the browser treat your server as its own.

### Retry Requests

The dashboard retries reactive tasks with `POST <mount path>/api/reactive/retry`. You can send the same request from your own tools, with the header `Content-Type: application/json`. The JSON body is a filter. It selects the same tasks as `GET <mount path>/api/reactive/list` with the same parameters:

| Field | Selects tasks |
| --- | --- |
| `task` | with this task name, or one of a list of names |
| `collection` | whose source collection has this name |
| `status` | with this status. Use a list or `"failed,pending"` for more than one |
| `errorMessage` | whose last error contains this text, in any letter case |
| `hasError` | with a last error (`true`) or without one (`false`) |
| `sourceDocId` | of this source document. Write the id as the list shows it |
| `_id` | with this task record id, or one of a list of ids |

A task must match all the fields you send. The list also accepts `limit` (50 by default, at most 500) and `skip`.

A request without any filter gets a `400`, so that a mistake does not run everything again. To retry every reactive task, including the completed ones, say so:

```json
{ "all": true }
```

You cannot combine `"all": true` with a filter. That is also a `400`.

A field that the request does not know, such as a misspelled one, is also a `400`. So is a field with a blank value (`""` or `null`), and a `status` that does not exist. The message says what is wrong, and no task runs. The list is more tolerant: it ignores an unknown field, a blank value lists everything, and an unknown status selects nothing. But a retry never selects other tasks than you wrote down.

The check for an empty filter is only in the HTTP API. In your code, [`retryReactiveTasks({})`](./reactive-tasks/management.md#retrying-tasks) retries everything.

## Read Preference

All lists and numbers are read from the primary of the replica set.
