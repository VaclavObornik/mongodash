import mongodash, * as namedExports from '../src';

describe('default export', () => {
    it('is the module with all named exports', () => {
        expect(mongodash).toBe(require('../src'));
        expect(mongodash.init).toBe(namedExports.init);
        expect(Object.keys(mongodash)).toEqual(expect.arrayContaining(['init', 'cronTask', 'reactiveTask', 'withLock', 'withTransaction']));
    });
});
