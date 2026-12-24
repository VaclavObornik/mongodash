import { createServer, IncomingHttpHeaders, request, Server } from 'http';
import { AddressInfo } from 'net';
import { getNewInstance, Instance } from '../testHelpers';

describe('dashboard request rules', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let server: Server;
    let port: number;
    let onError: jest.Mock;
    let parseBodyFirst: boolean;
    let allowedOrigin: string | undefined;

    beforeEach(async () => {
        instance = getNewInstance();
        mongodash = instance.mongodash;
        onError = jest.fn();
        instance.setOnError(onError);
        parseBodyFirst = false;
        allowedOrigin = undefined;
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        await mongodash.reactiveTask({ task: 'ship', collection: 'orders', filter: {}, handler: async () => undefined });
        await mongodash.getCollection('orders_tasks').insertOne({ task: 'ship', sourceDocId: 'a', status: 'failed', lastError: 'x', nextRunAt: null });
        await mongodash.cronTask('nightly', '1h', async () => undefined);

        server = createServer(async (req, res) => {
            if (allowedOrigin !== undefined) res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
            if (parseBodyFirst) {
                const chunks: Buffer[] = [];
                for await (const chunk of req) chunks.push(chunk);
                Object.assign(req, { body: JSON.parse(Buffer.concat(chunks).toString()) });
            }
            if (!(await mongodash.serveDashboard(req, res))) {
                res.statusCode = 404;
                res.end('not handled');
            }
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as AddressInfo).port;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await instance.cleanUpInstance();
        expect(onError).not.toHaveBeenCalled();
    });

    function send(method: string, path: string, headers: Record<string, string> = {}, body?: string) {
        return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
            const req = request({ host: '127.0.0.1', port, method, path, headers }, async (res) => {
                const chunks: Buffer[] = [];
                for await (const chunk of res) chunks.push(chunk);
                resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() });
            });
            req.on('error', reject);
            req.end(body);
        });
    }

    const storedState = async () => ({
        orders: await mongodash.getCollection('orders_tasks').find().toArray(),
        cron: await mongodash.getCollection('cronTasks').find().toArray(),
    });

    const wrongType = { status: 415, error: 'Send the body as JSON with the header "Content-Type: application/json"' };
    const otherSite = { status: 403, error: expect.stringMatching(/exact origin .* Access-Control-Allow-Origin/) };
    const json = { 'Content-Type': 'application/json' };

    describe.each([
        ['/dashboard/api/reactive/retry', { all: true }, { modifiedCount: 1 }],
        ['/dashboard/api/cron/trigger', { taskId: 'nightly' }, { success: true }],
    ])('POST %s', (path, body, result) => {
        it.each<[string, Record<string, string>]>([
            ['a script', json],
            ['a script that names the charset', { 'content-type': 'Application/JSON; charset=utf-8' }],
            ['the bundled UI', { ...json, 'Sec-Fetch-Site': 'same-origin', Origin: 'http://127.0.0.1' }],
            ['the bundled UI behind a proxy that changes the host', { ...json, 'Sec-Fetch-Site': 'same-origin', Origin: 'https://admin.example.com' }],
            ['another subdomain that the application allows', { ...json, 'Sec-Fetch-Site': 'same-site', Origin: 'https://admin.example.com' }],
            ['a browser extension', { ...json, 'Sec-Fetch-Site': 'none' }],
        ])('accepts %s', async (_sender, headers) => {
            const response = await send('POST', path, headers, JSON.stringify(body));
            expect(JSON.parse(response.body)).toEqual(result);
            expect(response.status).toBe(200);
        });

        it.each<[string, Record<string, string>, typeof wrongType]>([
            ['no content type', {}, wrongType],
            ['a no-cors fetch', { 'Content-Type': 'text/plain;charset=UTF-8' }, wrongType],
            ['a disguised content type', { 'Content-Type': 'text/plain; application/json' }, wrongType],
            ['a joined content type', { 'Content-Type': 'text/plain, application/json' }, wrongType],
            ['a form', { 'Content-Type': 'application/x-www-form-urlencoded' }, wrongType],
            ['a form with files', { 'Content-Type': 'multipart/form-data; boundary=x' }, wrongType],
            ['another site', { 'Content-Type': 'text/plain', 'Sec-Fetch-Site': 'cross-site' }, otherSite],
            ['another site with JSON', { ...json, 'Sec-Fetch-Site': 'cross-site', Origin: 'https://admin.example.com' }, otherSite],
        ])('refuses %s and changes nothing', async (_sender, headers, expected) => {
            const before = await storedState();
            for (parseBodyFirst of [false, true]) {
                const response = await send('POST', path, headers, JSON.stringify(body));
                expect({ status: response.status, error: JSON.parse(response.body).error }).toEqual(expected);
            }
            expect(await storedState()).toEqual(before);
        });

        describe('from another site', () => {
            const crossSite = { ...json, 'Sec-Fetch-Site': 'cross-site', Origin: 'https://admin.example.com' };

            it('is accepted when the application allows exactly this origin', async () => {
                allowedOrigin = 'https://admin.example.com';
                const response = await send('POST', path, crossSite, JSON.stringify(body));
                expect(JSON.parse(response.body)).toEqual(result);
                expect(response.status).toBe(200);
                expect(response.headers['access-control-allow-origin']).toBe(allowedOrigin);
            });

            it('is refused when the application allows the origin "null", which any page can have', async () => {
                allowedOrigin = 'null';
                expect((await send('POST', path, { ...crossSite, Origin: 'null' }, JSON.stringify(body))).status).toBe(403);
            });

            it.each([
                'https://other.example.com',
                'https://admin.example.com.evil.example',
                'https://admin.example.co',
                'http://admin.example.com',
                'https://admin.example.com, https://other.example.com',
                '*',
                'null',
                '',
            ])('is refused when the application allows only "%s"', async (origin) => {
                allowedOrigin = origin;
                const before = await storedState();
                const response = await send('POST', path, crossSite, JSON.stringify(body));
                expect({ status: response.status, error: JSON.parse(response.body).error }).toEqual(otherSite);
                expect(await storedState()).toEqual(before);
            });

            it('is refused without an Origin header', async () => {
                const { Origin: _origin, ...withoutOrigin } = crossSite;
                allowedOrigin = 'undefined';
                expect((await send('POST', path, withoutOrigin, JSON.stringify(body))).status).toBe(403);
            });

            it('still needs the JSON content type when the application allows the origin', async () => {
                allowedOrigin = 'https://admin.example.com';
                const response = await send('POST', path, { ...crossSite, 'Content-Type': 'text/plain' }, JSON.stringify(body));
                expect({ status: response.status, error: JSON.parse(response.body).error }).toEqual(wrongType);
            });
        });
    });

    it.each([
        '/api/info',
        '/api/reactive/list',
        '/api/cron/list',
        '/api/reactive/retry?all=true',
        '/api/reactive/retry?task=ship',
        '/api/cron/trigger?taskId=nightly',
        '/',
    ])('changes nothing for GET %s', async (path) => {
        const before = await storedState();
        await send('GET', `/dashboard${path}`, json);
        expect(await storedState()).toEqual(before);
    });
});
