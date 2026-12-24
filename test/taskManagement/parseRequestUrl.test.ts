import { IncomingMessage, ServerResponse } from 'http';
import { parseRequestUrl } from '../../src/task-management/parseRequestUrl';
import { serveDashboard } from '../../src/task-management/serveDashboard';

describe('parseRequestUrl', () => {
    it.each([
        ['', '/'],
        ['/', '/'],
        ['?a=1', '/'],
        ['/dash', '/dash'],
        ['/dash/', '/dash/'],
        ['/dash/api/info?a=1', '/dash/api/info'],
        ['/dash/api/info#hash?a=1', '/dash/api/info'],
        ['/dash//api/info', '/dash//api/info'],
        ['/@scope/x:y/api/info', '/@scope/x:y/api/info'],
        ['/dash\\api\\info', '/dash/api/info'],
        ['/caf%C3%A9/style%2Ecss', '/caf%C3%A9/style%2Ecss'],
        ['/dash/../../etc/passwd', '/dash/../../etc/passwd'],
        ['/dash/%2e%2e/etc/passwd', '/dash/%2e%2e/etc/passwd'],
        ['/dash\\..\\..\\etc\\passwd', '/dash/../../etc/passwd'],
        ['//host/api/info', '//host/api/info'],
        ['///api/info', '///api/info'],
        ['api/info', 'api/info'],
        ['*', '*'],
        ['http://host', '/'],
        ['http://host?a=1', '/'],
        ['HTTP://user:pass@host:3000/dash/api/info?a=1', '/dash/api/info'],
        ['http://host/dash?url=http://other/api/info', '/dash'],
        ['http://[malformed/api/info', '/api/info'],
        ['//user@[malformed/api/info', '//user@[malformed/api/info'],
    ])('reads the path of %j', (url, pathname) => {
        expect(parseRequestUrl(url).pathname).toBe(pathname);
    });

    it.each([
        ['', {}],
        ['?', {}],
        ['?a', { a: '' }],
        ['?a=', { a: '' }],
        ['?a=1&b=2', { a: '1', b: '2' }],
        ['?a=1&b=2&a=3&a=', { a: ['1', '3', ''], b: '2' }],
        ['?&&a=1&', { a: '1' }],
        ['?a=b=c', { a: 'b=c' }],
        ['??a=1', { '?a': '1' }],
        ['?a=1?b=2', { a: '1?b=2' }],
        ['?a=1;b=2', { a: '1;b=2' }],
        ['?a=x%20y+z%2B%26%3D%23', { a: 'x y z+&=#' }],
        ['?a=%C5%99', { a: 'ř' }],
        ['?a=%&b=%zz%41', { a: '%', b: '%zzA' }],
        ['?a=%ff', { a: '\ufffd' }],
        ['?a%5B%5D=1&a[]=2', { 'a[]': ['1', '2'] }],
        ['?hasOwnProperty=1&constructor=2', { hasOwnProperty: '1', constructor: '2' }],
        ['?a=1#b=2', { a: '1' }],
    ])('reads the query %j', (search, query) => {
        expect(parseRequestUrl(`/dash${search}`).query).toEqual(query);
        expect(parseRequestUrl(`http://host/dash${search}`).query).toEqual(query);
    });

    it('reads a parameter once, however often it is repeated', () => {
        const getAll = jest.spyOn(URLSearchParams.prototype, 'getAll');
        expect(parseRequestUrl(`/dash?${'a=1&'.repeat(1000)}`).query).toEqual({ a: Array(1000).fill('1') });
        expect(getAll).not.toHaveBeenCalled();
        getAll.mockRestore();
    });

    it.each(['http://[malformed/x', '//user@[malformed/x', '//%@host%/x'])('does not make the dashboard reject on %j', async (url) => {
        const handled = await serveDashboard({ url, method: 'GET' } as IncomingMessage, {} as ServerResponse, { dashboardPath: '/not-existing' });
        expect(handled).toBe(false);
    });
});
