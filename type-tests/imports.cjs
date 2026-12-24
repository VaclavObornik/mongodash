const assert = require('node:assert');
const mongodash = require('mongodash');
const testing = require('mongodash/testing');

const compiledDefaultImport = mongodash.default;

assert.equal(typeof mongodash.init, 'function');
assert.equal(compiledDefaultImport.init, mongodash.init);
assert.equal(typeof testing.waitUntil, 'function');
assert.equal('waitUntil' in mongodash, false);
