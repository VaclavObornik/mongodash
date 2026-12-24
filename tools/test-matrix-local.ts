import * as fs from 'fs';
import * as path from 'path';
import * as child_process from 'child_process';
import * as util from 'util';

// --- Configuration ---
const CONFIG_FILE = path.resolve(__dirname, '../test-matrix.json');
const NETWORK_NAME = 'mongodash-local-matrix-net';
const MONGO_CONTAINER_NAME = 'mongodash-local-mongo';
const NODE_CONTAINER_NAME = 'mongodash-local-node';

interface Combination {
    'node-version': string;
    'mongodb-version': string;
    'mongodb-driver-version': string;
}

// --- Helpers ---
const exec = util.promisify(child_process.exec);
const spawn = (cmd: string, args: string[], opts?: child_process.SpawnOptions) => {
    return new Promise<void>((resolve, reject) => {
        const proc = child_process.spawn(cmd, args, { stdio: 'inherit', ...opts });
        proc.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`Command ${cmd} ${args.join(' ')} failed with code ${code}`));
        });
        proc.on('error', reject);
    });
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Main Logic ---

async function loadCombinations(): Promise<Combination[]> {
    const content = await fs.promises.readFile(CONFIG_FILE, 'utf-8');
    return JSON.parse(content).include;
}

function describe(combination: Combination): string {
    return `Node ${combination['node-version']}, MongoDB ${combination['mongodb-version']}, driver ${combination['mongodb-driver-version']}`;
}

function describeAll(combinations: Combination[]): string {
    return combinations.map((combination) => `  ${describe(combination)}`).join('\n');
}

async function cleanupContainers() {
    try {
        await exec(`docker rm -fv ${MONGO_CONTAINER_NAME} ${NODE_CONTAINER_NAME}`);
    } catch {
        // Ignore errors if they don't exist
    }
    try {
        await exec(`docker network rm ${NETWORK_NAME}`);
    } catch {
        // Ignore
    }
}

async function waitForMongo() {
    for (let attempt = 0; attempt < 30; attempt++) {
        try {
            await exec(`docker exec ${MONGO_CONTAINER_NAME} mongosh --eval "db.adminCommand('ping')" --quiet`);
            return;
        } catch {
            await sleep(1000);
        }
    }
    throw new Error('MongoDB failed to start or is unreachable');
}

async function runTest(combination: Combination) {
    const { 'node-version': nodeVersion, 'mongodb-version': mongoVersion, 'mongodb-driver-version': driverVersion } = combination;
    console.log(`\n>>> Running test with: ${describe(combination)}`);

    try {
        await cleanupContainers();

        console.log('Creating Docker network...');
        await exec(`docker network create ${NETWORK_NAME}`);

        console.log(`Starting MongoDB ${mongoVersion}...`);
        await exec(`docker run -d --name ${MONGO_CONTAINER_NAME} --network ${NETWORK_NAME} mongo:${mongoVersion} mongod --replSet rs0`);

        console.log('Waiting for MongoDB to accept connections...');
        await waitForMongo();

        console.log('Initiating Replica Set...');
        await exec(`docker exec ${MONGO_CONTAINER_NAME} mongosh --eval "rs.initiate()" --quiet`);

        console.log('Waiting for Primary...');
        await sleep(2000);

        console.log(`Starting Node.js ${nodeVersion} test runner...`);
        const projectRoot = path.resolve(__dirname, '..');
        const testScript = [
            'echo ">>> Inside Container Setup"',
            // The installs below change package.json and node_modules, so they run in a copy.
            'mkdir /app',
            'tar -C /src --exclude=node_modules --exclude=./.git --exclude=./.claude -cf - . | tar -C /app -xf -',
            'cd /app',
            'npm install -g npm@11', // Same npm as CI; newer majors do not support every Node.js version in the matrix
            'npm ci',
            `npm install mongodb@${driverVersion}`,
            'echo ">>> Running Tests"',
            `export MONGODB_URI="mongodb://${MONGO_CONTAINER_NAME}:27017/mongodashTesting?replicaSet=rs0&directConnection=true"`,
            // With MONGODB_URI set, all Jest workers share one database.
            'npm run test:simple -- --runInBand',
        ].join(' && ');

        await spawn('docker', [
            'run',
            '--rm',
            '--name',
            NODE_CONTAINER_NAME,
            '--network',
            NETWORK_NAME,
            '-v',
            `${projectRoot}:/src:ro`,
            `node:${nodeVersion}`,
            '/bin/sh',
            '-c',
            testScript,
        ]);

        console.log('✅ Test run passed!');
    } finally {
        await cleanupContainers();
    }
}

async function main() {
    const { values } = util.parseArgs({
        options: {
            node: { type: 'string' },
            mongo: { type: 'string' },
            driver: { type: 'string' },
            all: { type: 'boolean' },
            list: { type: 'boolean' },
            help: { type: 'boolean' },
        },
    });

    if (values.help) {
        console.log('Usage: npm run test:matrix -- [options]');
        console.log('Runs the first combination in test-matrix.json that matches the given versions.');
        console.log('  --node <ver>    Node.js version');
        console.log('  --mongo <ver>   MongoDB server version');
        console.log('  --driver <ver>  MongoDB driver version, as written in test-matrix.json');
        console.log('  --all           Run every matching combination, not only the first one');
        console.log('  --list          Print the matching combinations and run nothing');
        return;
    }

    const combinations = await loadCombinations();
    const matching = combinations.filter(
        (combination) =>
            (values.node ?? combination['node-version']) === combination['node-version'] &&
            (values.mongo ?? combination['mongodb-version']) === combination['mongodb-version'] &&
            (values.driver ?? combination['mongodb-driver-version']) === combination['mongodb-driver-version'],
    );

    if (matching.length === 0) {
        throw new Error(`No combination in test-matrix.json matches these versions. Available:\n${describeAll(combinations)}`);
    }
    if (values.list) {
        console.log(describeAll(matching));
        return;
    }
    for (const combination of values.all ? matching : matching.slice(0, 1)) {
        await runTest(combination);
    }
}

main().catch((err: Error) => {
    console.error(`❌ ${err.message}`);
    process.exit(1);
});
