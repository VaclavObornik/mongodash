const { TestEnvironment } = require('jest-environment-node');

const HOOK_TIMEOUT_MS = 20_000;

// Jest has no timeout for hooks only. They reload the library and reset the database, which
// takes seconds on a busy machine, and one failed beforeAll fails its whole file.
module.exports = class extends TestEnvironment {
    handleTestEvent(event, state) {
        if (event.name === 'hook_start') {
            event.hook.timeout ??= Math.max(HOOK_TIMEOUT_MS, state.testTimeout);
        }
    }
};
