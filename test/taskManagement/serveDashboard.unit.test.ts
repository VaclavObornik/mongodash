import { noop } from 'lodash';
import { getNewInstance, Instance } from '../testHelpers';

// Mock fs only
jest.mock('fs', () => {
    const existsSync = jest.fn();
    const statSync = jest.fn();
    const stat = async (file: string) => {
        if (!existsSync(file)) throw new Error('ENOENT');
        return statSync(file);
    };
    return { existsSync, statSync, promises: { stat, readFile: stat }, createReadStream: jest.fn() };
});

describe('serveDashboard with a fake request, response and file system', () => {
    const DASHBOARD_PATH = '/mock/dist';

    let instance: Instance;
    let files: { existsSync: jest.Mock; statSync: jest.Mock; createReadStream: jest.Mock };
    let requestEvents: Record<string, (argument?: unknown) => void>;
    let request: any;
    let response: any;

    beforeEach(async () => {
        instance = getNewInstance();
        files = require('fs');
        await instance.initInstance({ runCronTasks: false });

        requestEvents = {};
        const on = jest.fn((event, listener) => (requestEvents[event] = listener));
        request = { headers: { 'content-type': 'application/json' }, on, destroy: jest.fn() };
        response = {
            statusCode: 404, // as Koa sets it before the dashboard is called
            setHeader: jest.fn(),
            hasHeader: () => false,
            getHeader: () => undefined,
            once: jest.fn(),
            end: jest.fn(),
            destroy: jest.fn(),
        };
    });

    afterEach(() => instance.cleanUpInstance());

    const serve = (method: string, url: string, options?: object) =>
        instance.mongodash.serveDashboard(Object.assign(request, { method, url }), response, options);
    const getAnswer = () => JSON.parse(response.end.mock.calls[0][0]);
    const sendBody = (body: string) => {
        requestEvents.data(body);
        requestEvents.end();
    };
    /** The dashboard has only this file. */
    const provideFile = (name: string) => {
        const stream = { pipe: jest.fn(), on: jest.fn() };
        files.existsSync.mockImplementation((file) => file === `${DASHBOARD_PATH}/${name}`);
        files.statSync.mockReturnValue({ isFile: () => true });
        files.createReadStream.mockReturnValue(stream);
        return { stream, fail: (error: Error) => stream.on.mock.calls.find(([event]) => event === 'error')[1](error) };
    };

    describe('API', () => {
        it.each(['/api/reactive/list?status=failed', '/api/utils/taskDashboard/api/reactive/list?status=failed', '/api/cron/list'])(
            'answers GET %s with a list',
            async (url) => {
                expect(await serve('GET', url)).toBe(true);
                expect(response.statusCode).toBe(200);
                expect(response.setHeader).toHaveBeenCalledWith('Content-Type', 'application/json');
                expect(getAnswer().items).toEqual([]);
            },
        );

        it.each(['/api/info', '/api/utils/taskDashboard/api/info'])('answers GET %s with the state of the application', async (url) => {
            expect(await serve('GET', url)).toBe(true);
            expect(getAnswer()).toEqual({ databaseName: expect.any(String), reactiveTasks: [], cronTasks: [] });
        });

        it('shows the tasks of the scheduler that it gets as an option', async () => {
            const scheduler = {
                getTaskManager: () => ({ getAllTaskStats: async () => ({}) }),
                getRegistry: () => ({ getAllTasks: () => [{ task: 'other', sourceCollection: { collectionName: 'others' } }] }),
            };
            await serve('GET', '/api/info', { scheduler });
            expect(getAnswer().reactiveTasks).toMatchObject([{ name: 'other', collection: 'others' }]);
        });

        it.each([
            ['/api/reactive/retry', { task: 'unknown' }, 400, "Task 'unknown' not found in registry."],
            ['/api/cron/trigger', { taskId: 'unknown' }, 404, 'No task with id "unknown" is registered.'],
        ])('says why POST %s was refused', async (url, body, statusCode, error) => {
            const handled = serve('POST', url);
            sendBody(JSON.stringify(body));
            expect(await handled).toBe(true);
            expect(response.statusCode).toBe(statusCode);
            expect(getAnswer()).toEqual({ error });
        });

        it('triggers a registered cron task', async () => {
            await instance.mongodash.cronTask('nightly', '1h', noop);
            const handled = serve('POST', '/api/cron/trigger');
            sendBody('{"taskId":"nightly"}');
            expect(await handled).toBe(true);
            expect(response.statusCode).toBe(200);
            expect(getAnswer()).toEqual({ success: true });
        });

        it('leaves an unknown API route to the application', async () => {
            instance.setOnError(noop); // the dashboard has no files
            expect(await serve('GET', '/api/unknown')).toBe(false);
        });
    });

    describe('files', () => {
        it.each([
            ['/style.css', 'style.css'],
            ['/api/utils/dashboard/style.css', 'style.css'],
            ['/some/route', 'index.html'],
            ['/api/utils/dashboard/view/123', 'index.html'],
        ])('answers GET %s with the file %s', async (url, name) => {
            const { stream } = provideFile(name);
            expect(await serve('GET', url, { dashboardPath: DASHBOARD_PATH })).toBe(true);
            expect(response.statusCode).toBe(200);
            expect(files.createReadStream.mock.calls).toEqual([[`${DASHBOARD_PATH}/${name}`]]);
            expect(stream.pipe).toHaveBeenCalledWith(response);
        });

        it('outside of the dashboard are never opened', async () => {
            provideFile('index.html');
            files.existsSync.mockReturnValue(true);
            await serve('GET', '/dashboard/../../../../etc/passwd', { dashboardPath: DASHBOARD_PATH });
            const opened = files.createReadStream.mock.calls.map(([file]) => file);
            expect(opened.filter((file) => !file.startsWith(`${DASHBOARD_PATH}/`) || file.includes('..'))).toEqual([]);
        });

        it('that cannot be opened are answered with 500', async () => {
            const file = provideFile('style.css');
            await serve('GET', '/style.css', { dashboardPath: DASHBOARD_PATH });
            file.fail(new Error('EMFILE'));
            expect(response.statusCode).toBe(500);
            expect(response.end).toHaveBeenCalled();
        });

        it('that fail in the middle break the connection, because a clean end would look like the whole file', async () => {
            const file = provideFile('style.css');
            await serve('GET', '/style.css', { dashboardPath: DASHBOARD_PATH });
            response.headersSent = true;
            file.fail(new Error('file removed mid-stream'));
            expect(response.destroy).toHaveBeenCalled();
            expect(response.end).not.toHaveBeenCalled();
        });
    });

    describe('the body of a request', () => {
        it.each<[string, () => void, number, string]>([
            ['that is not JSON', () => sendBody('this-is-not-json{'), 400, 'Invalid JSON body'],
            ['that is empty', () => requestEvents.end(), 400, 'taskId is required'],
            ['that ends too early', () => requestEvents.close(), 400, 'Request aborted before the body was received'],
            ['that is larger than 1 MB', () => requestEvents.data(Buffer.alloc(1_000_001)), 413, 'Request body too large'],
        ])('%s is refused', async (_name, send, statusCode, error) => {
            const handled = serve('POST', '/api/cron/trigger');
            send();
            expect(await handled).toBe(true);
            expect(response.statusCode).toBe(statusCode);
            expect(getAnswer()).toEqual({ error });
            expect(request.destroy).not.toHaveBeenCalled();
        });

        it('is not read when a parser has already put it in req.body', async () => {
            request.body = { taskId: '' };
            expect(await serve('POST', '/api/cron/trigger')).toBe(true);
            expect(request.on).not.toHaveBeenCalled();
            expect(getAnswer()).toEqual({ error: 'taskId is required' });
        });

        it('that cannot be read is reported once and answered with 500', async () => {
            const onError = jest.fn();
            instance.setOnError(onError);
            const failure = new Error('socket read failure');
            const handled = serve('POST', '/api/reactive/retry');
            requestEvents.error(failure);
            requestEvents.error(new Error('second failure'));
            requestEvents.end();
            expect(await handled).toBe(true);
            expect(response.statusCode).toBe(500);
            expect(response.end.mock.calls).toEqual([['{"error":"Internal server error"}']]);
            expect(onError.mock.calls).toEqual([[failure]]);
        });
    });
});
