import { runInNewContext } from 'vm';
import { onError, setGlobalOnError } from '../src/OnError';
import { onInfo, setGlobalOnInfo } from '../src/OnInfo';
import { waitUntil } from './testHelpers';

describe('onError and onInfo', () => {
    const failure = new Error('logger is broken');
    const throwing = () => {
        throw failure;
    };
    const rejecting = async () => {
        throw failure;
    };
    let consoleError: jest.SpyInstance;

    beforeEach(() => {
        consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => consoleError.mockRestore());

    describe.each([
        ['throws', throwing],
        ['rejects', rejecting],
    ])('a callback that %s', (_name, callback) => {
        it('leaves every error of onError on the console', async () => {
            const [first, second] = [new Error('first'), new Error('second')];
            setGlobalOnError(callback);

            onError(first);
            await waitUntil(() => consoleError.mock.calls.length === 2, { intervalMs: 1 });
            onError(second);
            await waitUntil(() => consoleError.mock.calls.length === 4, { intervalMs: 1 });

            const note = 'The onError function of mongodash failed on the error above:';
            expect(consoleError.mock.calls).toEqual([[first], [note, failure], [second], [note, failure]]);
        });

        it('leaves one line on the console for all events of onInfo', async () => {
            setGlobalOnInfo(callback);

            onInfo({ message: 'first', code: 'code' });
            onInfo({ message: 'second', code: 'code' });
            await new Promise(setImmediate);

            expect(consoleError.mock.calls).toEqual([['The onInfo function of mongodash failed. Its next failures will not be reported:', failure]]);
        });
    });

    describe('values of onError', () => {
        let errors: Error[];

        beforeEach(() => {
            errors = [];
            setGlobalOnError((error) => errors.push(error));
        });

        it.each([
            ['a text', 'boom', 'boom'],
            ['an object', { code: 5 }, '{ code: 5 }'],
            ['an object with a message', { message: 'boom', code: 5 }, 'boom'],
            ['undefined', undefined, 'undefined'],
        ])('turns %s into an error with the original value as its cause', (_name, reason, message) => {
            onError(reason as unknown as Error);

            expect(errors).toEqual([expect.any(Error)]);
            expect(errors[0]).toMatchObject({ message, cause: reason });
        });

        it('leaves a value on the console that cannot become an error', () => {
            const { proxy, revoke } = Proxy.revocable({}, {});
            revoke();

            onError(proxy as Error);

            expect(errors).toEqual([]);
            expect(consoleError.mock.calls[0][0]).toBe(proxy);
        });

        it.each([
            ['an error', new TypeError('boom')],
            ['an error from another context', runInNewContext("new Error('boom')")],
            ['an error that was made without its constructor', Object.create(Error.prototype, { message: { value: 'boom' } })],
        ])('passes %s as it is', (_name, error) => {
            onError(error);

            expect(errors).toHaveLength(1);
            expect(errors[0]).toBe(error);
        });
    });
});
