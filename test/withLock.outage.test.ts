import { getNewInstance, Instance, wait } from './testHelpers';
import { FaultyProxy } from './testHelpersProxy';

jest.setTimeout(30_000);

const COMPATIBILITY = '../src/mongoCompatibility';
const EXPIRE_IN = 3000;
const RENEWAL = 'expiresAtByServer';

describe('withLock - when a connection was cut without a word', () => {
    let first: Instance;
    let second: Instance;
    let proxy: FaultyProxy;
    let errors: string[];

    beforeAll(() => {
        const actual = jest.requireActual(COMPATIBILITY);
        jest.doMock(COMPATIBILITY, () => ({ ...actual, replyWithin: (limitMs = 1000) => actual.replyWithin(limitMs) }));
    });
    afterAll(() => {
        jest.dontMock(COMPATIBILITY);
    });

    beforeEach(async () => {
        errors = [];
        proxy = new FaultyProxy();
        first = getNewInstance();
        await first.initInstance({ uri: await proxy.start(), runCronTasks: false, onError: ({ message }) => errors.push(message) });
        second = getNewInstance();
        await second.initInstance({ runCronTasks: false }, { keepDatabase: true });
    });

    afterEach(async () => {
        await Promise.all([first.cleanUpInstance(), second.cleanUpInstance()]);
        proxy.stop();
    });

    const lock = (callback: () => Promise<string>, { mongodash }: Instance = first) => mongodash.withLock('key', callback, { expireIn: EXPIRE_IN });

    it('keeps the lock and returns the value when the reply to a renewal never comes', async () => {
        const events: string[] = [];
        const isRenewal = (data: Buffer) => data.includes(RENEWAL) && !data.includes('findAndModify');

        const value = lock(async () => {
            events.push('first starts');
            await proxy.silenceNext(isRenewal);
            await wait(1.5 * EXPIRE_IN);
            events.push('first ends');
            return 'value';
        });
        await wait(EXPIRE_IN / 2);
        await second.mongodash.withLock('key', async () => events.push('second starts'), { maxWaitForLock: 3 * EXPIRE_IN });

        expect(await value).toBe('value');
        expect(events).toEqual(['first starts', 'first ends', 'second starts']);
        expect(errors).toEqual([]);
    });

    it.each([
        ['acquires', 'findAndModify'],
        ['releases', 'delete'],
    ])('returns the value when the reply to the request that %s the lock never comes', async (_name, request) => {
        await lock(async () => 'creates the index');
        const silence = proxy.silenceNext(request);

        expect(await lock(async () => 'value')).toBe('value');

        await silence;
        expect(await lock(async () => 'next', second)).toBe('next');
        expect(errors).toEqual([]);
    });

    it('rejects when the reply to the creation of the index never comes, and works the next time', async () => {
        const silence = proxy.silenceNext('createIndexes');

        await expect(lock(async () => 'value')).rejects.toThrow('timed out');

        await silence;
        expect(await lock(async () => 'value')).toBe('value');
    });
});
