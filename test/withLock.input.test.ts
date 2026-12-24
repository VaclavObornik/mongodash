import { ObjectId } from 'mongodb';
import { createSandbox } from 'sinon';
import { inspect } from 'util';
import { getNewInstance, Instance } from './testHelpers';

const DAY_MS = 24 * 60 * 60 * 1000;
const LONGEST_TIMER_MS = 2 ** 31 - 1;

describe('withLock - arguments', () => {
    const sandbox = createSandbox();
    let instance: Instance;
    let withLock: Instance['mongodash']['withLock'];

    beforeAll(async () => {
        instance = getNewInstance();
        withLock = instance.mongodash.withLock;
        await instance.initInstance({ runCronTasks: false });
    });

    afterEach(() => sandbox.restore());
    afterAll(() => instance.cleanUpInstance());

    const readLockName = async () => {
        const [lock] = await instance.mongodash.getCollection<any>('locks').find().toArray();
        return lock._id;
    };

    const id = new ObjectId();
    it.each([
        ['', ''],
        ['key', 'key'],
        [0, '0'],
        [1, '1'],
        [id, id.toHexString()],
        [BigInt(5), '5'],
        [true, 'true'],
        [['a', 1], 'a,1'],
        [{ toString: () => 'custom' }, 'custom'],
    ])('locks the key %p as %p', async (key, lockName) => {
        expect(await withLock(key as string, readLockName)).toBe(lockName);
    });

    it.each([
        ['undefined', undefined],
        ['null', null],
        ['an object', { id: 1 }],
        ['an object without a prototype', Object.create(null)],
        ['a symbol', Symbol('key')],
    ])('refuses %s as the key', async (_name, key) => {
        const callback = jest.fn();

        await expect(withLock(key as string, callback)).rejects.toThrow('withLock(): the key must be a string, a number or an ObjectId, got ');
        expect(callback).not.toHaveBeenCalled();
    });

    it.each([[0], [-1], [NaN], [Infinity], [8.64e15], ['1000'], [true], [{}]])('refuses expireIn %p', async (expireIn) => {
        const callback = jest.fn();

        const message = `withLock(): 'expireIn' must be a positive, finite number of milliseconds, got ${inspect(expireIn)}.`;
        await expect(withLock('key', callback, { expireIn: expireIn as number })).rejects.toThrow(message);
        expect(callback).not.toHaveBeenCalled();
    });

    describe.each(['maxWaitForLock', 'startingDelay'])('%s', (option) => {
        it.each([[NaN], ['5000'], [true], [{}]])('refuses %p, also when the lock is free', async (value) => {
            const callback = jest.fn();

            const error = new TypeError(`withLock(): '${option}' must be a number of milliseconds, got ${inspect(value)}.`);
            await expect(withLock('key', callback, { [option]: value })).rejects.toThrow(error);
            expect(callback).not.toHaveBeenCalled();
        });
    });

    it.each([[undefined], [null], [1500.5], [DAY_MS], [200 * DAY_MS]])(
        'runs the callback with expireIn %p and starts no timer that would fire at once',
        async (expireIn) => {
            const setTimeoutSpy = sandbox.spy(globalThis, 'setTimeout');

            expect(await withLock('key', async () => 'done', { expireIn: expireIn as number })).toBe('done');

            const tooLong = setTimeoutSpy.args.map(([, ms]) => ms).filter((ms) => ms !== undefined && !(ms <= LONGEST_TIMER_MS));
            expect(tooLong).toEqual([]);
        },
    );
});
