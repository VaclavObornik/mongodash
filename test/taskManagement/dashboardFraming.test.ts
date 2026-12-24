import * as fs from 'fs';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { getNewInstance, Instance } from '../testHelpers';

describe('dashboard framing', () => {
    let instance: Instance;
    let server: Server;
    let origin: string;
    let appHeaders: Record<string, string | string[]>;
    let frameAncestors: any;
    let thrown: Error | undefined;
    let dashboardPath: string;
    const errors: Error[] = [];

    beforeAll(async () => {
        dashboardPath = fs.mkdtempSync(path.join(os.tmpdir(), 'mongodash-framing-'));
        fs.writeFileSync(path.join(dashboardPath, 'index.html'), 'the page');
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        server = createServer(async (req, res) => {
            for (const [name, value] of Object.entries(appHeaders)) res.setHeader(name, value);
            const handled = await instance.mongodash.serveDashboard(req, res, { frameAncestors, dashboardPath }).catch((error) => {
                thrown = error;
            });
            if (!handled) {
                res.statusCode = 404;
                res.end();
            }
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    beforeEach(() => {
        appHeaders = {};
        frameAncestors = undefined;
        thrown = undefined;
    });

    afterAll(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await instance.cleanUpInstance();
        fs.rmSync(dashboardPath, { recursive: true });
    });

    const frameHeaders = async (path = '/dashboard/api/info') => {
        const { headers } = await fetch(`${origin}${path}`);
        return { frameOptions: headers.get('x-frame-options'), policy: headers.get('content-security-policy') };
    };

    describe('by default', () => {
        it('is allowed only for the same origin', async () => {
            expect(await frameHeaders()).toEqual({ frameOptions: 'SAMEORIGIN', policy: null });
        });

        it('is not limited for a request left to the application', async () => {
            expect(await frameHeaders('/dashboard/missing.png')).toEqual({ frameOptions: null, policy: null });
        });
    });

    describe('with a rule of the application', () => {
        it.each<Record<string, string | string[]>>([
            { 'X-Frame-Options': 'DENY' },
            { 'Content-Security-Policy': "frame-ancestors 'none'" },
            { 'Content-Security-Policy': "default-src 'self';Frame-Ancestors https://admin.example.com; img-src *" },
            { 'Content-Security-Policy': ["default-src 'self'", 'frame-ancestors *'] },
        ])('keeps %j and adds nothing', async (headers) => {
            appHeaders = headers;
            expect(await frameHeaders()).toEqual({
                frameOptions: headers['X-Frame-Options'] ?? null,
                policy: [headers['Content-Security-Policy'] ?? []].flat().join(', ') || null,
            });
        });

        it('adds the default to a policy that says nothing about frames', async () => {
            const policy = "default-src 'self'; report-uri /frame-ancestors";
            appHeaders = { 'Content-Security-Policy': policy };
            expect(await frameHeaders()).toEqual({ frameOptions: 'SAMEORIGIN', policy });
        });
    });

    describe('with the frameAncestors option', () => {
        it.each([
            [[], "frame-ancestors 'self'"],
            [['https://admin.example.com'], "frame-ancestors 'self' https://admin.example.com"],
            [
                ['https://admin.example.com', 'http://localhost:5173', 'https://*.example.org', 'http://localhost:*'],
                "frame-ancestors 'self' https://admin.example.com http://localhost:5173 https://*.example.org http://localhost:*",
            ],
        ])('is allowed for the same origin and for %j', async (origins, policy) => {
            frameAncestors = origins;
            expect(await frameHeaders()).toEqual({ frameOptions: null, policy });
            expect(await frameHeaders('/dashboard/missing.png')).toEqual({ frameOptions: null, policy: null });
        });

        it('is allowed for every page with "any"', async () => {
            frameAncestors = 'any';
            expect(await frameHeaders()).toEqual({ frameOptions: null, policy: null });
        });

        it.each<Record<string, string>>([{ 'X-Frame-Options': 'DENY' }, { 'Content-Security-Policy': "frame-ancestors 'none'" }])(
            'follows the rule of the application, %j',
            async (headers) => {
                appHeaders = headers;
                for (frameAncestors of [['https://admin.example.com'], 'any']) {
                    expect(await frameHeaders()).toEqual({
                        frameOptions: headers['X-Frame-Options'] ?? null,
                        policy: headers['Content-Security-Policy'] ?? null,
                    });
                }
            },
        );

        it.each<[string | string[]]>([["default-src 'self'"], [["default-src 'self'", 'img-src *']]])('is a separate policy next to %j', async (policy) => {
            appHeaders = { 'Content-Security-Policy': policy };
            frameAncestors = ['https://admin.example.com'];
            const expected = [policy, "frame-ancestors 'self' https://admin.example.com"].flat().join(', ');
            expect(await frameHeaders()).toEqual({ frameOptions: null, policy: expected });
        });

        /** The errors of all the tests are kept, because each mistake is reported once per process. */
        async function expectOnlyApi(message: string) {
            for (let i = 0; i < 2; i++) {
                const page = await fetch(`${origin}/dashboard/`);
                expect(page.status).toBe(500);
                expect(await page.json()).toEqual({ error: 'Internal server error' });
                expect((await fetch(`${origin}/dashboard/api/info`)).status).toBe(200);
                for (const path of ['/dashboard/', '/dashboard/api/info']) {
                    expect(await frameHeaders(path)).toEqual({ frameOptions: 'SAMEORIGIN', policy: null });
                }
            }
            expect(thrown).toBeUndefined();
            expect(errors.filter((error) => error.message.startsWith(message))).toEqual([expect.any(TypeError)]);
        }

        it.each([
            '',
            '*',
            'https://*',
            'admin.example.com',
            'https://admin.example.com/',
            'https://admin.example.com/dashboard',
            'https://admin.example.com?x=1',
            'https://user@admin.example.com',
            'https://admin.*.com',
            'https://ad*.example.com',
            'https://admin.example.com https://evil.example',
            "https://admin.example.com; script-src 'unsafe-inline'",
            'https://admin.example.com\r\nSet-Cookie: a=b',
            'https://admin.example.com\n',
            'http://[::1]:3000',
            "'self'",
            'javascript:alert(1)',
            5,
            null,
        ])('refuses %j in the list', async (value) => {
            frameAncestors = ['https://admin.example.com', value];
            await expectOnlyApi(`frameAncestors: ${JSON.stringify(value)} is not an origin`);
        });

        it.each(['https://admin.example.com', '*', '', null, {}, true])('refuses %j instead of a list', async (value) => {
            frameAncestors = value;
            await expectOnlyApi('frameAncestors must be a list of origins or "any"');
        });
    });
});
