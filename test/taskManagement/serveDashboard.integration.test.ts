import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { _scheduler, init, serveDashboard } from '../../src/index';
import { HttpServer, startHttpServer } from '../testHelpersHttp';

const { getConnectionString } = require('../../tools/testingDatabase');

describe('serveDashboard Integration', () => {
    const onError = jest.fn();

    beforeAll(async () => {
        try {
            await init({
                uri: getConnectionString(),
                runCronTasks: false,
                onError,
            });
        } catch {
            // Might be already initialized by other tests
        }
    });

    it('should handle native Node.js http request', async () => {
        const req = {
            url: '/api/reactive/list',
            method: 'GET',
            on: () => {},
        } as any;

        let headerSet = false;
        let bodyEnded = false;
        const res = {
            setHeader: () => {
                headerSet = true;
            },
            hasHeader: () => false,
            getHeader: () => undefined,
            end: () => {
                bodyEnded = true;
            },
        } as any;

        const handled = await serveDashboard(req, res);
        assert.strictEqual(handled, true);
        assert.strictEqual(headerSet, true);
        assert.strictEqual(bodyEnded, true);
    });

    it('should handle Express-style request with prefix', async () => {
        const req = {
            url: '/admin/dashboard/api/cron/list',
            method: 'GET',
        } as any;

        let resData = '';
        const res = {
            setHeader: () => {},
            hasHeader: () => false,
            getHeader: () => undefined,
            end: (data: string) => {
                resData = data;
            },
        } as any;

        const handled = await serveDashboard(req, res);
        assert.strictEqual(handled, true);
        assert.ok(resData.includes('"items"'));
    });

    it('should handle Koa-style request (ctx.req, ctx.res)', async () => {
        const ctx = {
            req: {
                url: '/tasks/api/reactive/list',
                method: 'GET',
            },
            res: {
                setHeader: () => {},
                hasHeader: () => false,
                getHeader: () => undefined,
                end: () => {},
            },
        } as any;

        const handled = await serveDashboard(ctx.req, ctx.res);
        assert.strictEqual(handled, true);
    });

    it('should fall back to index.html for unknown routes (SPA)', async () => {
        const tempPath = path.join(__dirname, 'temp-dash');
        if (!fs.existsSync(tempPath)) fs.mkdirSync(tempPath, { recursive: true });
        fs.writeFileSync(path.join(tempPath, 'index.html'), '<html><body>Dashboard</body></html>');

        const req = {
            url: '/admin/dashboard/some-route',
            method: 'GET',
        } as any;

        let resContent = '';
        let resolveDone: (v: void) => void;
        const done = new Promise<void>((resolve) => {
            resolveDone = resolve;
        });

        const res = {
            setHeader: () => {},
            hasHeader: () => false,
            getHeader: () => undefined,
            write: (chunk: Buffer | string) => {
                resContent += chunk.toString();
            },
            on: () => {},
            once: () => {},
            emit: () => {},
            destroy: () => {},
            end: (data?: string) => {
                if (data) resContent += data;
                resolveDone();
            },
            writable: true,
        } as any;
        const handled = await serveDashboard(req, res, { dashboardPath: tempPath });

        assert.strictEqual(handled, true);
        await done;
        assert.strictEqual(resContent, '<html><body>Dashboard</body></html>');

        // Cleanup
        fs.unlinkSync(path.join(tempPath, 'index.html'));
        fs.rmdirSync(tempPath);
    });

    it('should return false for completely non-matching paths', async () => {
        const req = {
            url: '/other-app/some-path',
            method: 'GET',
        } as any;
        const res = {} as any;
        const handled = await serveDashboard(req, res, { dashboardPath: '/non-existent-path-for-test' });
        assert.strictEqual(handled, false);
    });

    describe('when the application has already answered', () => {
        let http: HttpServer;
        let result: Promise<boolean>;

        beforeEach(async () => {
            onError.mockClear();
            http = await startHttpServer((req, res) => {
                res.writeHead(503).end('Timeout');
                result = serveDashboard(req, res, { dashboardPath: path.join(__dirname, '../../dashboard') });
                result.catch(() => undefined);
            });
        });

        afterEach(async () => {
            jest.restoreAllMocks();
            await http.stop();
        });

        const get = async (url: string) => {
            const response = await fetch(`${http.origin}/dashboard${url}`);
            return { status: response.status, body: await response.text() };
        };

        it.each(['/api/info', '/'])('leaves the answer to %s alone', async (url) => {
            expect(await get(url)).toEqual({ status: 503, body: 'Timeout' });
            await expect(result).resolves.toBe(true);
            expect(onError).not.toHaveBeenCalled();
        });

        it('still reports an error', async () => {
            const error = new Error('The database is down');
            jest.spyOn(_scheduler, 'getTaskManager').mockImplementation(() => {
                throw error;
            });
            expect((await get('/api/info')).status).toBe(503);
            await expect(result).resolves.toBe(true);
            expect(onError.mock.calls).toEqual([[error]]);
        });
    });
});
