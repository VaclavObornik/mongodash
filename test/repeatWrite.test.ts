import { MongoNetworkError, MongoNotConnectedError, MongoServerError } from 'mongodb';
import { setGlobalOnError } from '../src/OnError';
import { repeatWrite } from '../src/repeatWrite';

describe('repeatWrite', () => {
    let reported: Error[];

    beforeEach(() => {
        reported = [];
        setGlobalOnError((error) => reported.push(error));
    });

    const failTimes = (times: number, error: Error) => {
        const write = jest.fn(async () => {
            if (write.mock.calls.length <= times) throw error;
            return 'stored';
        });
        return write;
    };

    it.each([
        ['a lost connection', new MongoNetworkError('connection closed')],
        ['a new primary', new MongoServerError({ message: 'not primary', code: 10107 })],
    ])('repeats a write after %s and reports the failure', async (_name, error) => {
        const write = failTimes(1, error);

        await expect(repeatWrite(write, () => true)).resolves.toBe('stored');

        expect(write).toHaveBeenCalledTimes(2);
        expect(reported).toEqual([error]);
    });

    it.each([
        ['that the server refuses', new MongoServerError({ message: 'too large', code: 10334 })],
        ['of a closed client', new MongoNotConnectedError('Client must be connected')],
    ])('does not repeat a write %s', async (_name, error) => {
        const write = failTimes(1, error);

        await expect(repeatWrite(write, () => true)).rejects.toBe(error);

        expect(write).toHaveBeenCalledTimes(1);
        expect(reported).toEqual([]);
    });

    it('rejects with the last error once it may not repeat any more', async () => {
        const error = new MongoNetworkError('connection closed');
        const write = failTimes(Infinity, error);

        await expect(repeatWrite(write, () => write.mock.calls.length < 3)).rejects.toBe(error);

        expect(write).toHaveBeenCalledTimes(3);
        expect(reported).toEqual([error, error]);
    });
});
