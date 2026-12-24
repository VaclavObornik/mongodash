import { createSecureHandler } from '../src/createSecureHandler';

describe('createSecureHandler', () => {
    const boom = new Error('boom');
    const throwing = () => {
        throw boom;
    };
    const rejecting = async () => {
        throw boom;
    };
    const thenableWithoutCatch = () => ({ then: (_resolve: unknown, reject: (reason: unknown) => void) => reject(boom) });
    let onFailure: jest.Mock;

    beforeEach(() => {
        onFailure = jest.fn();
    });

    it('returns the value of a successful sync handler', () => {
        const wrapped = createSecureHandler((a: number, b: number) => a + b, onFailure);
        expect(wrapped(2, 3)).toBe(5);
        expect(onFailure).not.toHaveBeenCalled();
    });

    it('resolves the value of a successful async handler', async () => {
        const wrapped = createSecureHandler(async () => 'ok', onFailure);
        await expect(wrapped()).resolves.toBe('ok');
        expect(onFailure).not.toHaveBeenCalled();
    });

    describe.each([
        ['throws', throwing],
        ['rejects', rejecting],
        ['returns a rejected thenable without a catch method', thenableWithoutCatch],
    ])('a handler that %s', (_name, handler: (...args: unknown[]) => unknown) => {
        it('gives the reason and the arguments to onFailure', async () => {
            const wrapped = createSecureHandler(handler, onFailure);

            expect(await wrapped('first', 2)).toBeUndefined();

            expect(onFailure.mock.calls).toEqual([[boom, ['first', 2]]]);
        });

        it('does not throw or reject when onFailure throws, too', async () => {
            onFailure.mockImplementation(throwing);

            expect(await createSecureHandler(handler, onFailure)()).toBeUndefined();

            expect(onFailure).toHaveBeenCalledTimes(1);
        });
    });
});
