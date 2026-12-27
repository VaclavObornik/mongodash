---
description: A web page with the state, errors and last runs of all tasks, and buttons to run them again. Mount it in your app, behind your login.
---

# Dashboard

The dashboard is a web page that shows what your reactive tasks and cron tasks are doing: which ones wait, run or have failed, with which error, and when they run next. A button runs a task again, or all tasks that match a filter. The page is part of the package and runs inside your own web server, so there is no other service to deploy.

![The dashboard: all tasks with their counts on the left, a table of reactive tasks with status, next run and last error on the right](./assets/dashboard.png)

## Add it to your app

One function, `serveDashboard(req, res)`, answers the requests for the page and for its HTTP API. In Express it looks like this:

```typescript
import express from 'express';
import { serveDashboard } from 'mongodash';

const app = express();

// requireAdmin is your own login check
app.use('/dashboard', requireAdmin, async (req, res, next) => {
    const handled = await serveDashboard(req, res);
    if (!handled) next();
});

app.listen(3000);
```

Call `init()` before the first request, then open `http://localhost:3000/dashboard`. [Koa](#koa), [Fastify](#fastify) and the [plain Node.js server](#plain-node-js) need a few lines more.

The function returns `true` when the request is answered, and `false` when your app has to answer it. It does not know the path where you mount it: it sends the page for every `GET` whose path does not look like a file name. So call it only for the requests under your path, as `app.use()` does above.

The page shows only the tasks that are registered in the process that answers the request. If you want the dashboard in a separate admin app, register the same tasks there. To run none of them in that app, do not call `startReactiveTasks()` and set [`runCronTasks: false`](./reference/init-options.md) in `init()`. The buttons still work, because the instances that run the tasks find the work in the database.

## Protect it

> [!WARNING]
> `serveDashboard()` has no login of its own. Everyone who can open its URL can read your task data and error messages, retry every reactive task and run every cron task. Put it behind the login check of your app, as in all examples on this page.

The page sends no token. Your check must work with something that the browser sends itself: a session cookie, HTTP Basic auth or a client certificate. A proxy in front of your app can do the check too, as long as nobody can reach the app around it.

Two built-in rules protect a user who is logged in. A page on another site cannot retry or start tasks in the name of that user, unless your app [allows its exact origin](./reference/dashboard-api.md#requests-from-other-sites). It also cannot show the dashboard in an invisible frame and make the user click in it, unless you [allow the frame](#embed-it-in-another-page).

Neither rule replaces the login. If only a private network protects the dashboard, a page on the internet can make the browser of somebody inside that network treat your server as part of that page (DNS rebinding). A login check stops that.

## What the page shows

The left side lists every task. The numbers next to a reactive task count its [task records](./reactive-tasks/core-concepts.md#the-task-record) by status, and the orange one counts the records that have a last error. Those can be waiting for their next attempt, so orange does not mean that a task has given up. A cron task shows the time of its next run, or a red `!` if its last run failed.

Everything on the page is from the last load. The page loads the data again when you change the view, a filter or the page of the table, when you press "Refresh", and several times in the 30 seconds after you retry or run a task. "Auto Refresh" is off by default and can load every 5, 10, 30 or 60 seconds. The gear opens the settings for the time zone and the format of dates, which your browser remembers. In a window narrower than 768 pixels, the button "Show the tasks" opens the list of tasks.

Filters, the page of the table and the open task are in the URL. A copied link shows a colleague the same view.

### Reactive tasks

The table has one row for each task and document, the next runs first and the finished ones at the end.

| To | Do this |
| :--- | :--- |
| Find the tasks of one document | Write its `_id` into "Search ID...", as the table shows it. |
| Find an error | Write a part of the message into "Filter error...". Upper and lower case do not matter. |
| Read the last error and the last runs | Click the row. Esc closes the details. |
| Run one task again | Press "Retry now" in the row or in the details. |
| Run many tasks again | Set the filters, then press "Retry Matching". It includes the rows on all pages. |

The search finds an `_id` that is a string, a number, an ObjectId, a UUID or a date. It does not find other types, such as objects. The status `processing` includes the tasks that run once more after the current run.

"Retry Matching" first shows the filters and the number of tasks and asks you to confirm. Without a filter the button is called "Retry All", and it runs every reactive task again, including the completed ones.

### Cron tasks

The table shows the status, the next run and the last run of each cron task. A click on a row opens its last five runs, the newest first, with the duration and the error of each. A run with "no result" has started, but its process ended or lost its lock before the result was stored.

"Run Now" starts the task whatever its schedule says. The button is off while the task runs. By default, an instance runs one cron task at a time ([`cronTaskConcurrency`](./reference/init-options.md)), so the start can wait for another cron task to end.

### What a retry does

A retried task becomes `pending`, is due immediately and gets [all its attempts](./reactive-tasks/policy-retry.md#retry-a-failed-task-by-hand) again. Fix the cause before you retry many tasks, or each of them fails five more times with the default policy. The last error and the last runs stay visible.

If the instance that answers the dashboard runs tasks, it starts the retried ones as soon as it has a free worker. Other instances find them within about 10 seconds, and a cron task within about 5. A reactive task that is running at that moment finishes its run and then runs once more.

`onInfo` gets an [event](./reference/events.md) with the code `CODE_MANUAL_TRIGGER` for each press of these buttons. It contains the filter or the id of the cron task, but not the user, because Mongodash does not know your login.

## Other frameworks

`serveDashboard()` works with the `IncomingMessage` and `ServerResponse` of Node.js. Every framework gives access to them, and the examples show what else each one needs.

### Koa

Koa sends its own response after the last middleware, so set `ctx.respond = false` when the dashboard has answered. If you use a body parser, copy the body to the native request, where `serveDashboard()` looks for it.

```typescript
import Koa from 'koa';
import { serveDashboard } from 'mongodash';

const app = new Koa();

app.use(async (ctx, next) => {
    if (!/^\/dashboard(\/|$)/.test(ctx.path)) return next();

    // requireAdmin is your own login check, a normal Koa middleware
    await requireAdmin(ctx, async () => {
        Object.assign(ctx.req, { body: ctx.request.body });

        const handled = await serveDashboard(ctx.req, ctx.res);
        if (!handled) return next();
        ctx.respond = false;
    });
});

app.listen(3000);
```

### Fastify

Fastify has already read the body when the handler runs, so pass it on. `reply.hijack()` tells Fastify that the response has been sent.

```typescript
import Fastify from 'fastify';
import { serveDashboard } from 'mongodash';

const app = Fastify();

for (const path of ['/dashboard', '/dashboard/*']) {
    // requireAdmin is your own login check, a normal Fastify hook
    app.all(path, { preHandler: requireAdmin }, async (request, reply) => {
        Object.assign(request.raw, { body: request.body });

        const handled = await serveDashboard(request.raw, reply.raw);
        return handled ? reply.hijack() : reply.callNotFound();
    });
}

await app.listen({ port: 3000 });
```

Headers that you or a plugin set on `reply` do not reach the dashboard, for example those of a CORS plugin. Set them on `reply.raw`.

### Plain Node.js

With the `http` module, check the path and the login yourself:

```typescript
import * as http from 'node:http';
import { serveDashboard } from 'mongodash';

const server = http.createServer(async (req, res) => {
    if (/^\/dashboard([/?]|$)/.test(req.url ?? '')) {
        // isAdmin is your own login check
        if (!(await isAdmin(req))) {
            res.writeHead(401).end('Unauthorized');
            return;
        }
        if (await serveDashboard(req, res)) return;
    }
    res.writeHead(404).end('Not found');
});

server.listen(3000);
```

### Body parsers

The dashboard needs no body parser, but one may run before it. It takes the parsed body from `req.body`, where `express.json()` puts it. If your framework keeps the body somewhere else, copy it to `req.body` of the native request, as in the examples for Koa and Fastify. The retry and run buttons get a `500` if the body has been read but `req.body` is missing, and [`onError`](./error-handling.md) gets an error that explains this.

## Bundled apps {#bundled-applications}

The page is a file in `node_modules/mongodash/dist/dashboard`. Bundlers such as esbuild, webpack or Rollup do not copy it. The API then works, but the page is not found, and `onError` gets one error that starts with `serveDashboard found no dashboard files`.

The first way to fix it is to keep `mongodash` out of the bundle, for example with `esbuild --external:mongodash`, and to install the package in production.

The second way is to copy the directory next to the bundle and to pass its path:

```bash
cp -R node_modules/mongodash/dist/dashboard dist/mongodash-dashboard
```

```typescript
const dashboardPath = path.join(__dirname, 'mongodash-dashboard');
const handled = await serveDashboard(req, res, { dashboardPath });
```

In an ES module, use `import.meta.dirname` instead of `__dirname`. Everyone who can open the dashboard can download any file from this directory, so keep nothing else in it. Copy the directory again with every new version of Mongodash.

## Content security policy

The page is one HTML file with its script and its styles inside. A policy with `script-src 'self'`, which is the default of [helmet](https://helmetjs.github.io/), blocks the script, and the page stays blank. The dashboard works with this policy:

```
default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:
```

Set it only for the path of the dashboard. With helmet in Express, add this line after your general `app.use(helmet())` and before the dashboard:

```typescript
app.use('/dashboard', helmet({ contentSecurityPolicy: { directives: { scriptSrc: ["'self'", "'unsafe-inline'"] } } }));
```

If you cannot use `'unsafe-inline'`, allow the script by its hash (`'sha256-...'`), which the browser prints to its console when it blocks the script. The hash changes with new versions of Mongodash.

## Embed it in another page

By default, only a page on the same origin can show the dashboard in an `<iframe>`. Otherwise any site could load it in an invisible frame and make your logged-in user click "Retry All" (clickjacking).

To show it in a page on another origin, name that origin in `frameAncestors`. The same origin always stays allowed.

```typescript
app.use('/dashboard', requireAdmin, async (req, res, next) => {
    const handled = await serveDashboard(req, res, { frameAncestors: ['https://admin.example.com'] });
    if (!handled) next();
});
```

```html
<!-- in a page of https://admin.example.com -->
<iframe src="https://api.example.com/dashboard" allow="clipboard-write"></iframe>
```

Without `allow="clipboard-write"`, browsers such as Chrome block the button that copies an id.

An origin has a scheme, a host and a port, but no path and no slash at the end. `https://*.example.com` allows every subdomain and `http://localhost:*` every port. The value `'any'` allows every page, and then nothing protects your users against clickjacking. If an origin is not valid, the page answers `500` and `onError` gets an error that names the value, so open the dashboard once after you change this option.

The login cookie works in the frame if both pages are on the same site, such as `admin.example.com` and `api.example.com`. For a completely different site, the cookie also needs `SameSite=None; Secure`, and some browsers block such cookies anyway.

A rule of your app takes precedence over the option: if your app has already set `X-Frame-Options`, or a `Content-Security-Policy` with `frame-ancestors`, the dashboard adds nothing. By default helmet sets both, so allow your admin page in the options of helmet. Browsers ignore `X-Frame-Options` when the policy has `frame-ancestors`.

```typescript
app.use('/dashboard', helmet({
    contentSecurityPolicy: {
        directives: {
            scriptSrc: ["'self'", "'unsafe-inline'"],
            frameAncestors: ["'self'", 'https://admin.example.com'],
        },
    },
}));
```

## Options

`serveDashboard(req, res, options)` takes three options, and you can leave out all of them.

| Option | Default | Meaning |
| :--- | :--- | :--- |
| `ui` | `true` | `false` serves only the [HTTP API](./reference/dashboard-api.md#serve-only-the-api), for your own page or scripts. |
| `dashboardPath` | the files in the package | The directory with the page, for a [bundled app](#bundled-applications). |
| `frameAncestors` | the same origin only | A list of origins, or `'any'`: who may [show the page in a frame](#embed-it-in-another-page). |

Your own tools can do everything that the page does. The [Dashboard HTTP API](./reference/dashboard-api.md) describes its requests with all fields, responses and errors. In the code of your app, use [`getReactiveTasks()` and `retryReactiveTasks()`](./reactive-tasks/management.md) and the [functions for cron tasks](./cron-tasks.md#control-the-runs).
