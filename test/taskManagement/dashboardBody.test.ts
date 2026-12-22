import { once } from 'events';
import { createServer, IncomingMessage, Server } from 'http';
import { AddressInfo, connect } from 'net';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';

describe('dashboard request body read before serveDashboard', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let server: Server;
    let port: number;
    let onError: jest.Mock;
    let middleware: (req: IncomingMessage) => Promise<unknown>;
    let handledRequests: number;

    beforeAll(async () => {
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError((error) => onError(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        await mongodash.cronTask('nightly', '1h', async () => undefined);

        server = createServer(async (req, res) => {
            await middleware(req);
            await mongodash.serveDashboard(req, res);
            handledRequests++;
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as AddressInfo).port;
    });

    beforeEach(async () => {
        onError = jest.fn();
        handledRequests = 0;
        await mongodash.getCollection('cronTasks').updateMany({}, { $set: { runImmediately: false } });
    });

    afterAll(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await instance.cleanUpInstance();
    });

    const read = async (req: IncomingMessage) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        return Buffer.concat(chunks);
    };

    const trigger = async (body = '{"taskId":"nightly"}') => {
        const response = await fetch(`http://127.0.0.1:${port}/dashboard/api/cron/trigger`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            signal: AbortSignal.timeout(3000),
        });
        return { status: response.status, body: await response.json() };
    };

    const isTriggered = async () => (await mongodash.getCollection('cronTasks').countDocuments({ runImmediately: true })) === 1;

    it.each<[string, (raw: Buffer) => unknown]>([
        ['an object', (raw) => JSON.parse(raw.toString())],
        ['text', (raw) => raw.toString()],
        ['a buffer', (raw) => raw],
    ])('is used when a parser left %s in req.body', async (_kind, parse) => {
        middleware = async (req) => Object.assign(req, { body: parse(await read(req)) });
        expect(await trigger()).toEqual({ status: 200, body: { success: true } });
        expect(await isTriggered()).toBe(true);
    });

    it('is read when a parser for another content type left an empty object, as in Express 4', async () => {
        middleware = async (req) => Object.assign(req, { body: {} });
        expect(await trigger()).toEqual({ status: 200, body: { success: true } });
        expect(await isTriggered()).toBe(true);
        expect(await trigger('{bad')).toEqual({ status: 400, body: { error: 'Invalid JSON body' } });
    });

    it('stays empty when the parser has read an empty object', async () => {
        middleware = async (req) => Object.assign(req, { body: JSON.parse(String(await read(req))) });
        expect(await trigger('{}')).toEqual({ status: 400, body: { error: 'taskId is required' } });
        expect(onError).not.toHaveBeenCalled();
    });

    it('stays empty when the parser has read a request without a body', async () => {
        middleware = async (req) => Object.assign(req, { body: (await read(req)).length ? undefined : {} });
        expect(await trigger('')).toEqual({ status: 400, body: { error: 'taskId is required' } });
        expect(onError).not.toHaveBeenCalled();
    });

    it('is used when a parser set it without reading the request', async () => {
        middleware = async (req) => Object.assign(req, { body: { taskId: 'nightly' } });
        expect(await trigger('{"taskId":"other"}')).toEqual({ status: 200, body: { success: true } });
        expect(await isTriggered()).toBe(true);
    });

    it('is not waited for when the request has none', async () => {
        middleware = async (req) => Object.assign(req, { body: {} });
        expect(await trigger('')).toEqual({ status: 400, body: { error: 'taskId is required' } });
    });

    it('is refused when it is text that is not JSON', async () => {
        middleware = async (req) => Object.assign(req, { body: String(await read(req)) });
        expect(await trigger('{bad')).toEqual({ status: 400, body: { error: 'Invalid JSON body' } });
        expect(onError).not.toHaveBeenCalled();
    });

    it('is an empty filter for a retry when every field in req.body is undefined', async () => {
        middleware = async (req) => {
            await read(req);
            Object.assign(req, { body: { status: undefined, all: undefined } });
        };
        const response = await fetch(`http://127.0.0.1:${port}/dashboard/api/reactive/retry`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        });
        expect(response.status).toBe(400);
        expect(((await response.json()) as { error: string }).error).toContain('The filter is empty.');
    });

    it('answers with an error when nothing is left in req.body', async () => {
        middleware = read;
        expect(await trigger()).toEqual({ status: 500, body: { error: 'Internal server error' } });
        expect(await isTriggered()).toBe(false);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError.mock.calls[0][0].message).toContain('it is not in "req.body"');
    });

    it('settles when the client left before the dashboard was called', async () => {
        const left = new Promise<void>((resolve) => {
            middleware = async (req) => {
                socket.destroy();
                await once(req, 'close').catch(() => undefined);
                resolve();
            };
        });
        const socket = connect(port, '127.0.0.1');
        socket.write('POST /dashboard/api/cron/trigger HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"taskId"');
        await left;
        await waitUntil(() => handledRequests === 1, { intervalMs: 10 });
        expect(onError).not.toHaveBeenCalled();
    });
});
