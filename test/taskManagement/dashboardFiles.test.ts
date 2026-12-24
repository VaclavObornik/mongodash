import { once } from 'events';
import * as fs from 'fs';
import { IncomingHttpHeaders, request } from 'http';
import { connect, Socket } from 'net';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import * as ts from 'typescript';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';
import { HttpServer, startHttpServer } from '../testHelpersHttp';

const SHIPPED_PAGE = '<html><title>Mongodash Task Management</title></html>';

describe('dashboard files', () => {
    let instance: Instance;
    let http: HttpServer;
    let directory: string;
    let dashboardPath: string | undefined;
    let serveDashboard: Instance['mongodash']['serveDashboard'];
    let appHeaders: Record<string, string>;
    let onError: jest.Mock;

    beforeAll(async () => {
        instance = getNewInstance();
        instance.setOnError((error) => onError(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        http = await startHttpServer(async (req, res) => {
            for (const [name, value] of Object.entries(appHeaders)) res.setHeader(name, value);
            if (!(await serveDashboard(req, res, { dashboardPath }))) {
                res.statusCode = 404;
                res.end('not handled');
            }
        });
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
        await http.stop();
        await instance.cleanUpInstance();
    });

    function send(target: string, method = 'GET') {
        return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
            const req = request({ host: '127.0.0.1', port: http.port, method, path: target }, async (res) => {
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
    const pageRequest = 'GET /dashboard HTTP/1.1\r\nHost: localhost\r\n\r\n';

    function writeLargePage() {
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
        return { countHandles: () => fs.readdirSync('/dev/fd').filter(isHandleOfFile).length };
    }

    itWithHandleList('closes the file when the client leaves during the download', async () => {
        const { countHandles } = writeLargePage();
        const startDownload = () =>
            new Promise<Socket>((resolve, reject) => {
                const socket = connect(http.port, '127.0.0.1', () => socket.write(pageRequest));
                socket.on('error', reject);
                socket.once('data', () => resolve(socket.pause()));
            });
        const sockets = await Promise.all(Array.from({ length: 20 }, startDownload));
        expect(countHandles()).toBe(20);

        sockets.forEach((socket) => socket.destroy());
        await waitUntil(() => countHandles() === 0, { intervalMs: 20, message: 'files stay open' });
        expect(onError).not.toHaveBeenCalled();
    });

    itWithHandleList('opens no file for a client that has already left', async () => {
        const { countHandles } = writeLargePage();
        let served = 0;
        serveDashboard = async (req, res, options) => {
            await once(res, 'close');
            const isServed = await instance.mongodash.serveDashboard(req, res, options);
            served++;
            return isServed;
        };
        for (let i = 0; i < 5; i++) {
            const socket = connect(http.port, '127.0.0.1', () => socket.write(pageRequest, () => socket.destroy()));
        }
        await waitUntil(() => served === 5, { intervalMs: 20, message: 'the requests are not served' });

        // Files that would be opened for these clients are open when a later download ends
        serveDashboard = instance.mongodash.serveDashboard;
        expect((await send('/dashboard')).body).toHaveLength(20_000_000);
        await waitUntil(() => countHandles() === 0, { intervalMs: 20, message: 'files stay open' });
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
    });

    describe('without the dashboardPath option', () => {
        const load = (directoryName: string | undefined, replaced: Record<string, unknown> = {}): Instance['mongodash']['serveDashboard'] => {
            const file = path.resolve(__dirname, '../../src/task-management/serveDashboard.ts');
            const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } });
            const loaded = { exports: {} as Record<string, any> };
            const requireFromSource = (id: string) => replaced[id] ?? require(id.startsWith('.') ? path.resolve(path.dirname(file), id) : id);
            const globals = { module: loaded, exports: loaded.exports, require: requireFromSource, ...(directoryName && { __dirname: directoryName }) };
            new Function(...Object.keys(globals), outputText)(...Object.values(globals));
            return loaded.exports.serveDashboard;
        };

        const write = (file: string, content: string) => {
            fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
            fs.writeFileSync(path.join(directory, file), content);
        };

        beforeEach(() => {
            dashboardPath = undefined;
        });

        it.each([
            ['the installed package', 'dist/lib/task-management', 'dist/dashboard'],
            ['the source code', 'src/task-management', 'dist/dashboard'],
            ['a bundle with the files copied to the default place', 'app/out/server', 'app/dashboard'],
        ])('serves the shipped files from %s', async (_name, codeDirectory, filesDirectory) => {
            fs.rmSync(path.join(directory, 'dashboard'), { recursive: true });
            write(`${filesDirectory}/index.html`, SHIPPED_PAGE);
            write(`${filesDirectory}/favicon.ico`, 'shipped icon');
            serveDashboard = load(path.join(directory, codeDirectory));

            expect(await send('/dashboard')).toMatchObject({ status: 200, body: SHIPPED_PAGE });
            expect(await send('/dashboard/favicon.ico')).toMatchObject({ status: 200, body: 'shipped icon' });
            expect(onError).not.toHaveBeenCalled();
        });

        it('searches for the shipped files once, also when it finds none', async () => {
            write('app/dashboard/index.html', '<html><title>My admin</title></html>');
            const readFile = jest.fn(fs.promises.readFile);
            serveDashboard = load(path.join(directory, 'app/out/server'), { fs: { ...fs, promises: { ...fs.promises, readFile } } });

            await Promise.all([send('/dashboard'), send('/dashboard/')]);
            await send('/dashboard/settings.json');
            expect(readFile).toHaveBeenCalledTimes(2);
        });

        it('serves no file of another drive on Windows', async () => {
            const files = { 'C:\\app\\dashboard\\favicon.ico': 'icon', 'D:\\secret.txt': 'secret' } as Record<string, string>;
            const windowsFs = {
                promises: { stat: async (name: string) => ({ isFile: () => name in files }) },
                createReadStream: (name: string) => Readable.from([files[name]]),
            };
            serveDashboard = load('C:\\', { fs: windowsFs, path: path.win32 });
            dashboardPath = 'C:\\app\\dashboard';

            expect(await send('/dashboard/favicon.ico')).toMatchObject({ status: 200, body: 'icon' });
            expect(await send('/dashboard/D:/secret.txt')).toMatchObject({ status: 404, body: 'not handled' });
        });

        it.each([
            ['its own directory at the default place', 'app/out/server', 'app/dashboard'],
            ['its own build at the other default place', 'app/out/server', 'app/dist/dashboard'],
            ['no __dirname (ES module)', undefined, 'app/dashboard'],
        ])('serves no files of a bundled application with %s', async (_name, codeDirectory, filesDirectory) => {
            write(`${filesDirectory}/index.html`, '<html><title>My admin</title></html>');
            write(`${filesDirectory}/settings.json`, '{"apiKey":"fake"}');
            serveDashboard = load(codeDirectory && path.join(directory, codeDirectory));

            expect(await send('/dashboard/settings.json')).toMatchObject({ status: 404, body: 'not handled' });
            expect(await send('/dashboard')).toMatchObject({ status: 404, body: 'not handled' });
            expect(await send('/dashboard/')).toMatchObject({ status: 404, body: 'not handled' });
            expect((await send('/dashboard/api/info')).status).toBe(200);
            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toContain('found no dashboard files, so it answers only API requests');
        });
    });
});
