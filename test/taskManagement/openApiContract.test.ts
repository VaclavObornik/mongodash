import Ajv2020 from 'ajv/dist/2020';
import * as fs from 'fs';
import { noop } from 'lodash';
import { Timestamp } from 'mongodb';
import * as path from 'path';
import { apiRoutes, Route, RouteName } from '../../src/task-management/apiDefinition';
import { createOpenApiDocument } from '../../tools/generate-openapi';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';
import { HttpServer, startHttpServer } from '../testHelpersHttp';

const routes = Object.entries<Route>(apiRoutes) as [RouteName, Route][];
const spec = createOpenApiDocument('1.2.3') as any;

/** Extra properties are errors here, but the published document allows them, so that new ones do not break clients. */
function forbidExtraProperties(schema: any): any {
    if (Array.isArray(schema)) return schema.map(forbidExtraProperties);
    if (schema === null || typeof schema !== 'object') return schema;
    const copy = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, forbidExtraProperties(value)]));
    return copy.properties && copy.required ? { ...copy, additionalProperties: false } : copy;
}

/** Collects the properties that the data has, as paths in the schema. */
function collectProperties(schema: any, data: any, seen: Set<string>, prefix: string): void {
    if (schema.$ref) return collectProperties(spec.components.schemas[schema.$ref.split('/').pop()], data, seen, schema.$ref.split('/').pop());
    if (Array.isArray(data)) return data.forEach((item) => collectProperties(schema.items, item, seen, `${prefix}[]`));
    for (const [name, property] of Object.entries<any>(schema.properties ?? {})) {
        if (data?.[name] === undefined) continue;
        seen.add(`${prefix}.${name}`);
        collectProperties(property, data[name], seen, `${prefix}.${name}`);
    }
}

function listProperties(schema: any, prefix: string): string[] {
    if (schema.$ref) return listProperties(spec.components.schemas[schema.$ref.split('/').pop()], schema.$ref.split('/').pop());
    if (schema.items) return listProperties(schema.items, `${prefix}[]`);
    return Object.entries<any>(schema.properties ?? {}).flatMap(([name, property]) => [`${prefix}.${name}`, ...listProperties(property, `${prefix}.${name}`)]);
}

describe('OpenAPI document of the dashboard API', () => {
    const { paths, components } = spec;
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    ajv.addFormat('date-time', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    ajv.addSchema({ $id: 'strict', paths: forbidExtraProperties(paths), components: forbidExtraProperties(components) });

    const operationOf = ({ method, path: routePath }: Route) => paths[routePath][method.toLowerCase()];
    const contentSchema = (content: any) => content['application/json'].schema;
    const pointer = (...keys: string[]) => keys.map((key) => key.replace(/~/g, '~0').replace(/\//g, '~1')).join('/');

    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let http: HttpServer;
    let releaseBusyTask: () => void;
    let busyRun: Promise<void>;
    const seen = new Set<string>();

    const tasksWith = (filter: object) => mongodash.getCollection('orders_tasks').countDocuments(filter);

    beforeAll(async () => {
        instance = getNewInstance();
        instance.setOnError(noop);
        mongodash = instance.mongodash;
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10 });

        const fail = async () => {
            throw new Error('Timeout (5s)');
        };
        const failAlways = { retryPolicy: { type: 'fixed', interval: '1h', maxAttempts: 1 } } as const;
        await mongodash.reactiveTask({ task: 'ship', collection: 'orders', debounce: 0, handler: async () => undefined });
        await mongodash.reactiveTask({ task: 'charge', collection: 'orders', debounce: 0, handler: fail, ...failAlways });
        await mongodash.reactiveTask({ task: 'invoice', collection: 'orders', debounce: 0, handler: fail });
        await mongodash.reactiveTask({ task: 'email', collection: 'users', filter: {}, handler: async () => undefined });
        await mongodash.getCollection<any>('orders').insertMany([{ _id: 'o1' }, { _id: 5 }]);
        await mongodash.startReactiveTasks();
        await waitUntil(async () => (await tasksWith({ lastFinalizedAt: { $exists: true } })) === 6);
        await mongodash.stopReactiveTasks();
        await mongodash.getCollection('orders_tasks').updateOne({ task: 'ship', sourceDocId: 5 }, { $set: { status: 'processing', nextRunAt: new Date() } });

        let release: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        await mongodash.cronTask('never-run', '1h', async () => undefined);
        await mongodash.cronTask('good', '1h', async () => undefined);
        await mongodash.cronTask('broken', '1h', fail);
        await mongodash.cronTask('busy', '1h', () => released);
        await mongodash.runCronTask('good');
        await mongodash.runCronTask('broken').catch(() => undefined);
        busyRun = mongodash.runCronTask('busy');
        releaseBusyTask = () => release();

        http = await startHttpServer(async (req, res) => {
            if (!(await mongodash.serveDashboard(req, res, { ui: false }))) {
                res.statusCode = 404;
                res.end('not handled');
            }
        });
        await waitUntil(async () => (await call(apiRoutes.listCronTasks, '?filter=busy')).body.items[0].status === 'running');
    });

    afterEach(() => jest.restoreAllMocks());

    afterAll(async () => {
        releaseBusyTask();
        await busyRun;
        await http.stop();
        await instance.cleanUpInstance();
    });

    /** Sends the request and checks the answer against the document. */
    async function call(route: Route, query = '', body?: unknown, headers: Record<string, string> = { 'Content-Type': 'application/json' }) {
        const response = await fetch(`${http.origin}/dashboard${route.path}${query}`, {
            method: route.method,
            ...(route.method === 'POST' && { headers, body: typeof body === 'string' ? body : JSON.stringify(body) }),
        });
        const json: any = await response.json();
        const { content } = operationOf(route).responses[response.status] ?? {};
        if (!content) throw new Error(`${route.path} answered with the undocumented status ${response.status}`);
        expect(Object.keys(content)).toEqual([response.headers.get('content-type')]);

        const ref = `strict#/${pointer('paths', route.path, route.method.toLowerCase(), 'responses', String(response.status), 'content', 'application/json', 'schema')}`;
        const validate = ajv.compile({ $ref: ref });
        validate(json);
        expect(validate.errors ?? []).toEqual([]);
        collectProperties(contentSchema(content), json, seen, `${route.path} ${response.status}`);
        return { status: response.status, body: json };
    }

    const { listReactiveTasks, retryReactiveTasks, listCronTasks, triggerCronTask, getInfo } = apiRoutes;

    describe('routes', () => {
        it('are the ones that the dashboard handles', async () => {
            const { apiHandlers } = require('../../src/task-management/serveDashboard');
            expect(Object.keys(apiHandlers).sort()).toEqual(routes.map(([name]) => name).sort());
            expect(Object.keys(paths).sort()).toEqual(routes.map(([, route]) => route.path).sort());

            for (const routePath of Object.keys(paths)) {
                for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
                    const response = await fetch(`${http.origin}/dashboard${routePath}`, { method });
                    const isHandled = (await response.text()) !== 'not handled';
                    expect([method, routePath, isHandled]).toEqual([method, routePath, method.toLowerCase() in paths[routePath]]);
                }
            }
        });

        it('are defined only in the API definition', () => {
            const directory = path.resolve(__dirname, '../../src/task-management');
            const files = fs.readdirSync(directory).filter((file) => file !== 'apiDefinition.ts');
            const elsewhere = files.flatMap((file) => fs.readFileSync(path.join(directory, file), 'utf8').match(/['"`]\/api\/\w[^'"`]*/g) ?? []);
            expect(elsewhere).toEqual([]);
        });
    });

    describe('successful answers', () => {
        it('match the document in every state of the tasks', async () => {
            const reactive = await call(listReactiveTasks);
            expect(new Set(reactive.body.items.map((item: any) => item.status))).toEqual(new Set(['completed', 'failed', 'pending', 'processing']));
            await call(listReactiveTasks, '?collection=unknown');
            await call(getInfo);

            expect((await call(triggerCronTask, '', { taskId: 'never-run' })).body).toEqual({ success: true });
            const cron = await call(listCronTasks);
            const statuses = Object.fromEntries(cron.body.items.map((item: any) => [item._id, item.status]));
            expect(statuses).toEqual({ 'never-run': 'scheduled', good: 'idle', broken: 'failed', busy: 'running' });
            expect((await call(retryReactiveTasks, '', { task: 'email' })).body).toEqual({ modifiedCount: 0 });

            const documented = routes.flatMap(([, route]) => listProperties(contentSchema(operationOf(route).responses[200].content), `${route.path} 200`));
            expect(documented.filter((property) => !seen.has(property))).toEqual([]);
        });

        it('do not contain the internal fields of the stored record', async () => {
            const internal = {
                lastObservedValues: { email: 'secret@example.com' },
                resetRetriesOnDataChange: true,
                nextRunAtByServer: { value: new Date(), serverTime: new Date() },
                planning: new Timestamp({ t: 1, i: 1 }),
                triggerSignature: 'signature',
                yieldedSince: new Date(),
                scheduledAt: new Date(),
                lockExpiresAt: new Date(),
            };
            const records = mongodash.getCollection('orders_tasks');
            const { insertedId } = await records.insertOne({
                ...(await records.findOne({ task: 'charge' })),
                ...internal,
                _id: 'stored',
                sourceDocId: 'x',
            } as any);
            const [item] = (await call(listReactiveTasks, `?_id=${insertedId}`)).body.items;
            const [stored] = (await mongodash.getReactiveTasks({ _id: String(insertedId) })).items;
            await records.deleteOne({ _id: insertedId });

            expect(stored).toMatchObject(internal);
            expect(Object.keys(stored).filter((name) => !(name in item))).toEqual(expect.arrayContaining(Object.keys(internal)));
            expect(item).toEqual(JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(stored).filter(([name]) => !(name in internal))))));
        });
    });

    describe('errors', () => {
        const json = { 'Content-Type': 'application/json' };
        const commandErrors = (route: Route, body: object): Record<number, () => ReturnType<typeof call>> => ({
            400: () => call(route, '', '{bad'),
            403: () => call(route, '', body, { ...json, 'Sec-Fetch-Site': 'cross-site' }),
            413: () => call(route, '', JSON.stringify({ taskId: 'x'.repeat(1_000_001) })),
            415: () => call(route, '', body, { 'Content-Type': 'text/plain' }),
        });
        const withFailingHandler = (route: Route, body?: object) => () => {
            const { apiHandlers } = require('../../src/task-management/serveDashboard');
            const [name] = routes.find(([, other]) => other === route)!;
            jest.spyOn(apiHandlers, name).mockRejectedValue(new Error('connect ECONNREFUSED'));
            return call(route, '', body);
        };

        const requests: Record<RouteName, Record<number, () => ReturnType<typeof call>>> = {
            listReactiveTasks: { 400: () => call(listReactiveTasks, '?task=unknown'), 500: withFailingHandler(listReactiveTasks) },
            retryReactiveTasks: { ...commandErrors(retryReactiveTasks, { task: 'ship' }), 500: withFailingHandler(retryReactiveTasks, { task: 'ship' }) },
            listCronTasks: { 400: () => call(listCronTasks, '?filter=a&filter=b'), 500: withFailingHandler(listCronTasks) },
            triggerCronTask: {
                ...commandErrors(triggerCronTask, { taskId: 'good' }),
                404: () => call(triggerCronTask, '', { taskId: 'unknown' }),
                500: withFailingHandler(triggerCronTask, { taskId: 'good' }),
            },
            getInfo: { 500: withFailingHandler(getInfo) },
        };

        it.each(routes)('of %s are all documented and match the document', async (name, route) => {
            const documented = Object.keys(operationOf(route).responses).filter((status) => status !== '200');
            expect(Object.keys(requests[name])).toEqual(documented);
            for (const [status, request] of Object.entries(requests[name])) {
                expect((await request()).status).toBe(Number(status));
                jest.restoreAllMocks();
            }
        });
    });

    describe('query parameters', () => {
        const parameters = (route: Route) => operationOf(route).parameters as any[];
        const count = async (route: Route, query: string) => (await call(route, query)).body.total;

        it.each([listReactiveTasks, listCronTasks] as Route[])('can be empty, are limited and ignore unknown names ($path)', async (route) => {
            const all = (await call(route)).body;
            for (const { name } of parameters(route)) {
                expect((await call(route, `?${name}=`)).body.total).toBe(all.total);
            }
            const { items, total } = (await call(route, '?foo=1&sort=x&all=true')).body;
            expect({ items, total }).toEqual({ items: all.items, total: all.total });

            const { minimum, maximum, default: defaultLimit } = parameters(route).find(({ name }) => name === 'limit').schema;
            expect((await call(route, '')).body.limit).toBe(defaultLimit);
            expect((await call(route, `?limit=${maximum + 1}`)).body.limit).toBe(maximum);
            expect((await call(route, '?limit=-7')).body.limit).toBe(minimum);
            expect((await call(route, '?skip=2')).body.offset).toBe(2);
        });

        it('can have an unknown status, which selects nothing', async () => {
            const { schema } = parameters(listReactiveTasks).find(({ name }) => name === 'status');
            expect(schema.items).toEqual({ type: 'string' });
            expect(await count(listReactiveTasks, '?status=unknown')).toBe(0);
            expect(await count(listReactiveTasks, '?status=unknown,failed')).toBe(await count(listReactiveTasks, '?status=failed'));
        });

        it('take lists in the documented style', async () => {
            const style = (name: string) => parameters(listReactiveTasks).find((parameter) => parameter.name === name);
            expect(style('task')).toMatchObject({ style: 'form', explode: true, schema: { type: 'array' } });
            expect(await count(listReactiveTasks, '?task=ship&task=charge')).toBe(4);
            expect(style('status')).toMatchObject({ style: 'form', explode: false, schema: { type: 'array' } });
            expect(await count(listReactiveTasks, '?status=failed,processing')).toBe(3);
        });

        it.each([['?hasError=maybe'], ['?collection=a&collection=b'], ['?errorMessage=a&errorMessage=b'], ['?sourceDocId=a&sourceDocId=b']])(
            'refuse a value of another type (%s)',
            async (query) => {
                expect((await call(listReactiveTasks, query)).status).toBe(400);
            },
        );
    });

    describe('request bodies', () => {
        const isDocumented = (route: Route, body: unknown) => ajv.validate(contentSchema(operationOf(route).requestBody.content), body);

        it.each([
            { all: true },
            { all: false },
            { all: true, task: 'ship' },
            { all: false, task: 'ship' },
            { all: 'maybe' },
            { all: 'true' },
            { all: 'true', task: 'ship' },
            { all: 'false' },
            { all: 'false', task: 'ship' },
            { all: null },
            {},
            { task: 'ship' },
            { task: ['ship', 'charge'] },
            { task: '' },
            { task: null },
            { task: 5 },
            { task: { $ne: null } },
            { task: [{ $ne: null }] },
            { collection: 'orders' },
            { collection: ['orders'] },
            { status: 'failed' },
            { status: 'failed, pending' },
            { status: ['failed', 'pending'] },
            { status: ['failed , pending', ' completed '] },
            { status: [] },
            { status: { $ne: 'x' } },
            { status: 'unknown' },
            { status: 'failed,unknown' },
            { status: 'failed,' },
            { status: ['failed', 'unknown'] },
            { status: [''] },
            { status: 'Failed' },
            { errorMessage: 'timeout' },
            { errorMessage: ['timeout'] },
            { hasError: true },
            { hasError: 'true' },
            { hasError: 'false' },
            { hasError: 'yes' },
            { hasError: 5 },
            { sourceDocId: 'o1' },
            { sourceDocId: 5 },
            { _id: 'x' },
            { _id: ['x'] },
            { _id: 5 },
            { task: 'ship', foo: 1 },
            { task: 'ship', limit: 5 },
            { task: 'ship', status: '' },
        ])('of a retry are accepted exactly when the document allows them (%j)', async (body) => {
            const { status } = await call(retryReactiveTasks, '', body);
            expect(status).toBe(isDocumented(retryReactiveTasks, body) ? 200 : 400);
        });

        it.each([{ taskId: 'good' }, { taskId: 'good', foo: 1 }, {}, { taskId: '' }, { taskId: null }, { taskId: 5 }, { taskId: ['good'] }])(
            'of a cron trigger are accepted exactly when the document allows them (%j)',
            async (body) => {
                const { status } = await call(triggerCronTask, '', body);
                expect(status).toBe(isDocumented(triggerCronTask, body) ? 200 : 400);
            },
        );
    });
});
