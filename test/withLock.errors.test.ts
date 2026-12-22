import { ObjectId } from 'mongodb';
import { isLockAlreadyAcquiredError, LockAlreadyAcquiredError } from '../src/withLock';

describe('isLockAlreadyAcquiredError', () => {
    const id = new ObjectId();
    const equalId = new ObjectId(id.toHexString());

    it.each([
        ['the same string', 'key', 'key'],
        ['the same ObjectId', id, id],
        ['an equal ObjectId', id, equalId],
        ['the text of the ObjectId', id, id.toHexString()],
        ['the same number', 1, 1],
        ['the text of the number', 1, '1'],
        ['zero', 0, 0],
        ['an empty string', '', ''],
        ['no key', 'key', undefined],
        ['null', 'key', null],
    ])('is true for %s', (_name, lockedKey, key) => {
        expect(isLockAlreadyAcquiredError(new LockAlreadyAcquiredError(lockedKey), key as string)).toBe(true);
    });

    it.each([
        ['another string', 'key', 'another'],
        ['another ObjectId', id, new ObjectId()],
        ['zero instead of another key', 'key', 0],
        ['an empty string instead of another key', 'key', ''],
        ['another number', 0, 1],
    ])('is false for %s', (_name, lockedKey, key) => {
        expect(isLockAlreadyAcquiredError(new LockAlreadyAcquiredError(lockedKey), key)).toBe(false);
    });

    it('is false for another error', () => {
        expect(isLockAlreadyAcquiredError(new Error('The lock is already acquired.'))).toBe(false);
        expect(isLockAlreadyAcquiredError(undefined, 'key')).toBe(false);
    });
});
