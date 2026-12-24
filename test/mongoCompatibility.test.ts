import { ObjectId, Timestamp } from 'mongodb';
import { EJSON, getTimestampSeconds } from '../src/mongoCompatibility';

describe('mongoCompatibility', () => {
    describe('getTimestampSeconds', () => {
        it('should return the seconds of a Timestamp created by the installed driver', () => {
            expect(getTimestampSeconds(new Timestamp({ t: 1766400000, i: 5 }))).toBe(1766400000);
        });

        it('should support Timestamps with only one of the accessors', () => {
            expect(getTimestampSeconds({ t: 123 })).toBe(123);
            expect(getTimestampSeconds({ getHighBits: () => 123 })).toBe(123);
        });
    });

    describe('EJSON', () => {
        it('should stringify an ObjectId created by the installed driver', () => {
            const id = new ObjectId('0123456789abcdef01234567');
            expect(EJSON.stringify(id, { relaxed: false })).toBe('{"$oid":"0123456789abcdef01234567"}');
        });
    });
});
