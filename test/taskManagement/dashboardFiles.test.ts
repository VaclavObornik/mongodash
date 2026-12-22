import * as fs from 'fs';
import { createServer, IncomingHttpHeaders, request, Server } from 'http';
import { AddressInfo, connect, Socket } from 'net';
import * as os from 'os';
import * as path from 'path';
import * as ts from 'typescript';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';

describe('dashboard files', () => {
    let instance: Instance;
    let server: Server;
    let port: number;
    let directory: string;
    let dashboardPath: string | undefined;
    let serveDashboard: Instance['mongodash']['serveDashboard'];
    let appHeaders: Record<string, string>;
    let onError: jest.Mock;

    beforeAll(async () => {
        instance = getNewInstance();
        instance.setOnError((error) => onError(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        server = createServer(async (req, res) => {
            for (const [name, value] of Object.entries(appHeaders)) res.setHeader(name, value);
            if (!(await serveDashboard(req, res, { dashboardPath }))) {
                res.statusCode = 404;
                res.end('not handled');
            }
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as AddressInfo).port;
    });

    beforeEach(() => {
        onError = jest.fn();
        appHeaders = {};
        serveDashboard = instance.mongodash.serveDashboard;
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mongodash-files-'));
        dashboardPath = path.join(directory, 'dashboard');
        fs.mkdirSync(path.join(dashboardPath, 'assets/icons'), { recursive: true });
        fs.writeFileSync(path.join(directory, 'secret.txt'), 'secret');
        fs.writeFileSync(path.join(dashboardPath, 'index.html'), '<html>UI</html>');
        fs.writeFileSync(path.join(dashboardPath, 'favicon.ico'), 'icon');
        fs.writeFileSync(path.join(dashboardPath, 'assets/icons/logo.svg'), '<svg/>');
    });

    afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

    afterAll(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await instance.cleanUpInstance();
    });

    function send(target: string, method = 'GET') {
        return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
            const req = request({ host: '127.0.0.1', port, method, path: target }, async (res) => {
                const chunks: Buffer[] = [];
                for await (const chunk of res) chunks.push(chunk);
                resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() });
            });
            req.on('error', reject);
            req.end();
        });
    }

    it.each([
        ['/', 200, '<html>UI</html>'],
        ['/admin/dashboard', 200, '<html>UI</html>'],
        ['/admin/dashboard/', 200, '<html>UI</html>'],
        ['/admin/dashboard/index.html', 200, '<html>UI</html>'],
        ['/admin/dashboard/some/page?x=1', 200, '<html>UI</html>'],
        ['/admin/v1.2/', 200, '<html>UI</html>'],
        ['/favicon.ico', 200, 'icon'],
        ['/admin/dashboard/favicon.ico', 200, 'icon'],
        ['/admin/dashboard/assets/icons/logo.svg', 200, '<svg/>'],
        ['/a/b/c/d/e/f/g/h/i/j/k/assets/icons/logo.svg', 200, '<svg/>'],
        ['/admin/dashboard/assets', 200, '<html>UI</html>'],
        ['/admin/dashboard/logo.svg', 404, 'not handled'],
        ['/admin/dashboard/missing.png', 404, 'not handled'],
        ['/dashboard/../secret.txt', 404, 'not handled'],
        ['/dashboard/assets/../../secret.txt', 404, 'not handled'],
        ['/dashboard/..\\secret.txt', 404, 'not handled'],
        ['/dashboard/%2e%2e/secret.txt', 404, 'not handled'],
        [`/dashboard/${'x'.repeat(5000)}.png`, 404, 'not handled'],
    ])('answers %s with %d', async (target, status, body) => {
        expect(await send(target)).toMatchObject({ status, body });
    });

    it('answers a URL with thousands of segments promptly', async () => {
        const target = `/dashboard${'/x'.repeat(7000)}.y`;
        const startedAt = Date.now();
        const responses = await Promise.all(Array.from({ length: 30 }, () => send(target)));
        expect(responses.map(({ status }) => status)).toEqual(responses.map(() => 404));
        expect(Date.now() - startedAt).toBeLessThan(3000);
    });

    const itWithHandleList = fs.existsSync('/dev/fd') ? it : it.skip;

    itWithHandleList('closes the file when the client leaves during the download', async () => {
        const file = path.join(dashboardPath!, 'index.html');
        fs.writeFileSync(file, Buffer.alloc(20_000_000));
        const { dev, ino } = fs.statSync(file);
        const isHandleOfFile = (handle: string) => {
            try {
                const stats = fs.fstatSync(Number(handle));
                return stats.dev === dev && stats.ino === ino;
            } catch {
                return false;
            }
        };
        const countHandles = () => fs.readdirSync('/dev/fd').filter(isHandleOfFile).length;

        const startDownload = () =>
            new Promise<Socket>((resolve, reject) => {
                const socket = connect(port, '127.0.0.1', () => socket.write('GET /dashboard HTTP/1.1\r\nHost: localhost\r\n\r\n'));
                socket.on('error', reject);
                socket.once('data', () => resolve(socket.pause()));
            });
        const sockets = await Promise.all(Array.from({ length: 20 }, startDownload));
        expect(countHandles()).toBe(20);

        sockets.forEach((socket) => socket.destroy());
        await waitUntil(() => countHandles() === 0, { intervalMs: 20, message: 'files stay open' });
        expect(onError).not.toHaveBeenCalled();
    });

    describe('response headers', () => {
        const dashboardHeaders = async (target: string, method?: string) => {
            const { headers } = await send(target, method);
            return ['content-type', 'cache-control', 'x-content-type-options'].map((name) => headers[name]);
        };

        it.each([
            ['/dashboard', 'text/html', 'no-cache'],
            ['/dashboard/favicon.ico', 'image/x-icon', 'no-cache'],
            ['/dashboard/api/info', 'application/json', 'no-store'],
            ['/dashboard/api/reactive/list?task=nope', 'application/json', 'no-store'],
        ])('protect %s', async (target, type, cacheControl) => {
            const expected = [type, cacheControl, 'nosniff'];
            expect(await dashboardHeaders(target)).toEqual(expected);
            expect(await dashboardHeaders(target, 'HEAD')).toEqual(expected);
        });

        it('protect a refused command', async () => {
            expect(await dashboardHeaders('/dashboard/api/cron/trigger', 'POST')).toEqual(['application/json', 'no-store', 'nosniff']);
        });

        it('keep the file caching of the application, but never cache the API', async () => {
            appHeaders = { 'Cache-Control': 'private, max-age=60' };
            expect(await dashboardHeaders('/dashboard')).toEqual(['text/html', 'private, max-age=60', 'nosniff']);
            expect(await dashboardHeaders('/dashboard/api/info')).toEqual(['application/json', 'no-store', 'nosniff']);
        });

        it('leave framing to the application', async () => {
            expect((await send('/dashboard')).headers).not.toHaveProperty('x-frame-options');
            appHeaders = { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" };
            expect((await send('/dashboard')).headers).toMatchObject({ 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" });
        });

        it('are not added to a request left to the application', async () => {
            expect(await dashboardHeaders('/dashboard/missing.png')).toEqual([undefined, undefined, undefined]);
        });
    });

    it.each([
        ['/dashboard', 200],
        ['/dashboard/favicon.ico', 200],
        ['/dashboard/api/info', 200],
        ['/dashboard/api/reactive/list?task=nope', 400],
        ['/dashboard/missing.png', 404],
    ])('answers HEAD %s like GET, without a body', async (target, status) => {
        expect(await send(target)).toMatchObject({ status });
        expect(await send(target, 'HEAD')).toMatchObject({ status, body: '' });
    });

    describe('that are missing', () => {
        const pageStatuses = async () => [(await send('/dashboard')).status, (await send('/dashboard/')).status];

        it('are reported once, for a page, and the API works', async () => {
            dashboardPath = path.join(directory, 'nowhere');
            expect((await send('/dashboard/favicon.ico')).status).toBe(404);
            expect(onError).not.toHaveBeenCalled();

            expect(await pageStatuses()).toEqual([404, 404]);
            expect((await send('/dashboard/api/info')).status).toBe(200);
            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toContain(`found no dashboard files in "${dashboardPath}"`);
            expect(onError.mock.calls[0][0].message).toContain('"dashboardPath" option');
        });

        it('are reported from an ES module bundle, where __dirname is not defined', async () => {
            const file = path.resolve(__dirname, '../../src/task-management/serveDashboard.ts');
            const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } });
            const bundled = { exports: {} as Record<string, any> };
            const requireFromSource = (id: string) => require(id.startsWith('.') ? path.resolve(path.dirname(file), id) : id);
            new Function('module', 'exports', 'require', outputText)(bundled, bundled.exports, requireFromSource);
            serveDashboard = bundled.exports.serveDashboard;

            const servedPath = dashboardPath;
            dashboardPath = undefined;
            expect(await pageStatuses()).toEqual([404, 404]);
            expect((await send('/dashboard/api/info')).status).toBe(200);
            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toContain('found no dashboard files, so');

            dashboardPath = servedPath;
            expect((await send('/dashboard')).body).toBe('<html>UI</html>');
        });
    });
});
