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
        const loadWithModules = (driver: object, bson: object) => {
            let loaded: unknown;
            jest.isolateModules(() => {
                jest.doMock('mongodb', () => driver);
                jest.doMock('bson', () => bson);
                loaded = require('../src/mongoCompatibility').EJSON;
            });
            jest.dontMock('mongodb');
            jest.dontMock('bson');
            return loaded;
        };

        it('should stringify an ObjectId created by the installed driver', () => {
            const id = new ObjectId('0123456789abcdef01234567');
            expect(EJSON.stringify(id, { relaxed: false })).toBe('{"$oid":"0123456789abcdef01234567"}');
        });

        it('should prefer the EJSON re-exported by the driver over a separately installed bson', () => {
            const driverEJSON = {};
            expect(loadWithModules({ BSON: { EJSON: driverEJSON } }, { EJSON: {} })).toBe(driverEJSON);
        });

        it('should fall back to the bson package when the driver does not re-export BSON', () => {
            const packageEJSON = {};
            expect(loadWithModules({}, { EJSON: packageEJSON })).toBe(packageEJSON);
        });

        it('should explain what is missing when neither the driver nor the bson package provides EJSON', () => {
            jest.isolateModules(() => {
                jest.doMock('mongodb', () => ({}));
                jest.doMock('bson', () => {
                    throw new Error("Cannot find module 'bson'");
                });
                expect(() => require('../src/mongoCompatibility')).toThrow('mongodash needs the "bson" package');
            });
            jest.dontMock('mongodb');
            jest.dontMock('bson');
        });
    });
});
