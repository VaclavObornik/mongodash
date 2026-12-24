/**
 * Type-checks `type-tests/` against the packed library and loads the library in Node.js, the way an app sees it.
 * Usage: node scripts/check-consumer-types.js [text to select combinations, e.g. "mongodb@6"]
 */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');

const run = promisify(execFile);

const DRIVERS = ['mongodb@4.9.0', 'mongodb@4.17', 'mongodb@5', 'mongodb@6', 'mongodb@7', 'mongodb@8'];
const PROMETHEUS_CLIENTS = [
    { name: 'none' },
    { name: 'prom-client@14', fixture: 'registry.prom-client.ts' },
    { name: 'prom-client@15', fixture: 'registry.prom-client.ts' },
    { name: '@prometheus-io/client@0.16', fixture: 'registry.prometheus-io-client.ts' },
];
const RESOLUTIONS = {
    node16: { module: 'node16', moduleResolution: 'node16' },
    bundler: { module: 'esnext', moduleResolution: 'bundler' },
};
const IMPORT_SCRIPTS = ['imports.cjs', 'imports.mjs'];

const ROOT = path.join(__dirname, '..');
const FIXTURES = path.join(ROOT, 'type-tests');
const TSC = require.resolve('typescript/bin/tsc');
const NODE_TYPES = `@types/node@${require('../package.json').devDependencies['@types/node']}`;

async function checkCombination(workDir, tarball, { driver, client }) {
    const appDir = path.join(workDir, `${driver}-${client.name}`.replace(/[^\w.-]/g, '_'));
    fs.mkdirSync(appDir);
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));

    const packages = [tarball, driver, NODE_TYPES, ...(client.fixture ? [client.name] : [])];
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--loglevel=error', ...packages], { cwd: appDir });

    const files = ['consumer.ts', 'expectType.ts', ...(client.fixture ? [client.fixture] : [])];
    [...files, ...IMPORT_SCRIPTS].forEach((file) => fs.copyFileSync(path.join(FIXTURES, file), path.join(appDir, file)));

    const row = { driver, 'prometheus client': client.name };
    const check = async (name, args) => {
        try {
            await run(process.execPath, args, { cwd: appDir });
            row[name] = 'ok';
        } catch (error) {
            row[name] = 'FAILED';
            process.exitCode = 1;
            console.error(`\n${driver}, ${client.name}, ${name}:\n${error.stdout || error.message}`);
        }
    };
    await Promise.all([
        ...IMPORT_SCRIPTS.map((script) => check(script, [script])),
        ...Object.entries(RESOLUTIONS).map(([resolution, options]) => {
            const config = `tsconfig.${resolution}.json`;
            // "declaration" also reports a type in a public signature that an app cannot name.
            const compilerOptions = {
                ...options,
                target: 'es2022',
                lib: ['es2022'],
                types: ['node'],
                strict: true,
                skipLibCheck: false,
                declaration: true,
                noEmit: true,
            };
            fs.writeFileSync(path.join(appDir, config), JSON.stringify({ compilerOptions, files }));
            return check(resolution, [TSC, '-p', config]);
        }),
    ]);
    return row;
}

async function main() {
    // Outside the repository, so that nothing resolves from its node_modules.
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mongodash-types-'));
    try {
        await run('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', workDir], { cwd: ROOT });
        const tarball = path.join(workDir, fs.readdirSync(workDir)[0]);

        const combinations = DRIVERS.flatMap((driver) => PROMETHEUS_CLIENTS.map((client) => ({ driver, client }))).filter(({ driver, client }) =>
            `${driver} ${client.name}`.includes(process.argv[2] ?? ''),
        );
        if (combinations.length === 0) throw new Error(`No combination matches "${process.argv[2]}".`);

        const rows = [];
        const pending = [...combinations.entries()];
        const worker = async () => {
            for (let next = pending.shift(); next; next = pending.shift()) {
                rows[next[0]] = await checkCombination(workDir, tarball, next[1]);
            }
        };
        await Promise.all(Array.from({ length: os.availableParallelism() }, worker));
        console.table(rows, ['driver', 'prometheus client', ...Object.keys(RESOLUTIONS), ...IMPORT_SCRIPTS]);
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

main();
