import * as fs from 'fs';
import { createServer, IncomingHttpHeaders, request, Server } from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { getNewInstance, Instance } from '../testHelpers';

describe('dashboard files', () => {
    let instance: Instance;
    let server: Server;
    let port: number;
    let directory: string;
    let dashboardPath: string;
    let onError: jest.Mock;

    beforeAll(async () => {
        instance = getNewInstance();
        instance.setOnError((error) => onError(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        server = createServer(async (req, res) => {
            if (!(await instance.mongodash.serveDashboard(req, res, { dashboardPath }))) {
                res.statusCode = 404;
                res.end('not handled');
            }
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as AddressInfo).port;
    });

    beforeEach(() => {
        onError = jest.fn();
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
});
