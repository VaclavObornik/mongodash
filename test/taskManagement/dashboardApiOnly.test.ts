import * as fs from 'fs';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import * as path from 'path';
import { getNewInstance, Instance } from '../testHelpers';

describe('serveDashboard without the UI', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let server: Server;
    let origin: string;
    let onError: jest.Mock;
    let options: Parameters<Instance['mongodash']['serveDashboard']>[2];
    let results: boolean[];

    const dashboardPath = path.resolve(__dirname, '../../dashboard');

    beforeAll(async () => {
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError((error) => onError(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        await mongodash.reactiveTask({ task: 'ship', collection: 'orders', filter: {}, handler: async () => undefined });
        await mongodash.getCollection('orders_tasks').insertOne({ task: 'ship', sourceDocId: 'a', status: 'failed', lastError: 'x', nextRunAt: null });
        await mongodash.cronTask('nightly', '1h', async () => undefined);

        server = createServer(async (req, res) => {
            const handled = await mongodash.serveDashboard(req, res, options);
            results.push(handled);
            if (!handled) {
                res.statusCode = 404;
                res.end('next handler');
            }
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    beforeEach(() => {
        onError = jest.fn();
        results = [];
        options = { ui: false, dashboardPath };
    });

    afterEach(() => jest.restoreAllMocks());

    afterAll(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await instance.cleanUpInstance();
    });

    const call = async (method: string, target: string, body?: string, headers?: Record<string, string>) => {
        const response = await fetch(`${origin}${target}`, { method, body, headers });
        const { date: _date, ...responseHeaders } = Object.fromEntries(response.headers);
        return { status: response.status, headers: responseHeaders, body: await response.text() };
    };

    it.each<[string, string, string | undefined]>([
        ['GET', '/dashboard/api/info', undefined],
        ['HEAD', '/dashboard/api/info', undefined],
        ['GET', '/dashboard/api/reactive/list?task=ship&hasError=true', undefined],
        ['GET', '/dashboard/api/reactive/list?hasError=maybe', undefined],
        ['GET', '/dashboard/api/cron/list?filter=night', undefined],
        ['POST', '/dashboard/api/reactive/retry', '{"task":"nope"}'],
        ['POST', '/dashboard/api/reactive/retry', '{}'],
        ['POST', '/dashboard/api/reactive/retry', '{"tsk":"ship"}'],
        ['POST', '/dashboard/api/cron/trigger', '{"taskId":"nope"}'],
        ['POST', '/dashboard/api/cron/trigger', '{"taskId":"nightly"}'],
    ])('answers %s %s %s like with the UI', async (method, target, body) => {
        const headersOfRequests: Record<string, string>[] = [
            { 'Content-Type': 'application/json' },
            { 'Content-Type': 'text/plain' },
            { 'Sec-Fetch-Site': 'cross-site' },
        ];
        for (const headers of headersOfRequests) {
            options = { ui: false, dashboardPath };
            const response = await call(method, target, body, headers);
            options = { dashboardPath };
            expect(response).toEqual(await call(method, target, body, headers));
        }
        expect(results).toEqual(Array(6).fill(true));
    });

    it.each(['/', '/dashboard', '/dashboard/', '/dashboard/index.html', '/dashboard/favicon.ico', '/dashboard/api/unknown', '/dashboard/api/'])(
        'leaves GET %s to the application and does not touch the file system',
        async (target) => {
            const lookups = [jest.spyOn(fs.promises, 'stat'), jest.spyOn(fs.promises, 'readFile'), jest.spyOn(fs, 'createReadStream')];
            for (options of [{ ui: false }, { ui: false, dashboardPath }, { ui: false, dashboardPath: '/nowhere' }]) {
                expect(await call('GET', target)).toMatchObject({ status: 404, body: 'next handler' });
            }
            expect(results).toEqual([false, false, false]);
            lookups.forEach((lookup) => expect(lookup).not.toHaveBeenCalled());
            expect(onError).not.toHaveBeenCalled();
        },
    );

    it('serves the UI for ui: true and when it is not set', async () => {
        for (options of [{ dashboardPath }, { ui: true, dashboardPath }]) {
            expect((await call('GET', '/dashboard')).body).toContain('<div id="app">');
        }
    });
});
