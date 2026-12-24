import assert from 'node:assert';
import defaultImport, { cronTask, init, reactiveTask, withLock } from 'mongodash';
import * as namespaceImport from 'mongodash';
import { waitUntil } from 'mongodash/testing';

for (const [name, namedImport] of Object.entries({ cronTask, init, reactiveTask, withLock })) {
    assert.equal(typeof namedImport, 'function', name);
    assert.equal(defaultImport[name], namedImport, name);
    assert.equal(namespaceImport[name], namedImport, name);
}
assert.equal(typeof waitUntil, 'function');
