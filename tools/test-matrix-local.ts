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
        await exec(`docker rm -f ${MONGO_CONTAINER_NAME} ${NODE_CONTAINER_NAME}`);
    } catch {
        // Ignore errors if they don't exist
    }
    try {
        await exec(`docker network rm ${NETWORK_NAME}`);
    } catch {
        // Ignore
    }
}

async function runTest(combination: Combination) {
    const { 'node-version': nodeVersion, 'mongodb-version': mongoVersion, 'mongodb-driver-version': driverVersion } = combination;
    console.log(`\n>>> Running test with: ${describe(combination)}`);

    try {
        await cleanupContainers();

        // 1. Create Network
        console.log('Creating Docker network...');
        await exec(`docker network create ${NETWORK_NAME}`);

        // 2. Start MongoDB
        console.log(`Starting MongoDB ${mongoVersion}...`);
        // Use mongo:version tag. For 4.x/5.x/6.x/7.x usually just number works or number.0
        // Matrix has "7", "8".
        const mongoImage = `mongo:${mongoVersion}`;
        await exec(`docker run -d --name ${MONGO_CONTAINER_NAME} --network ${NETWORK_NAME} ${mongoImage} mongod --replSet rs0`);

        // Wait for Mongo to be ready
        console.log('Waiting for MongoDB to accept connections...');
        let retries = 30;
        let connected = false;
        while (retries > 0) {
            try {
                // Try simple eval inside container
                await exec(`docker exec ${MONGO_CONTAINER_NAME} mongosh --eval "db.adminCommand('ping')" --quiet`);
                connected = true;
                break;
            } catch {
                // Try legacy mongo shell if mongosh missing (older versions)
                try {
                    await exec(`docker exec ${MONGO_CONTAINER_NAME} mongo --eval "db.adminCommand('ping')" --quiet`);
                    connected = true;
                    break;
                } catch {
                    await sleep(1000);
                    retries--;
                }
            }
        }
        if (!connected) throw new Error('MongoDB failed to start or is unreachable');

        // Initiate Replica Set
        console.log('Initiating Replica Set...');
        // Try mongosh first, then mongo
        try {
            await exec(
                `docker exec ${MONGO_CONTAINER_NAME} mongosh --eval "try { rs.initiate(); } catch(e) { if (e.codeName !== 'AlreadyInitialized') throw e; }" --quiet`,
            );
        } catch {
            await exec(
                `docker exec ${MONGO_CONTAINER_NAME} mongo --eval "try { rs.initiate(); } catch(e) { if (e.codeName !== 'AlreadyInitialized') throw e; }" --quiet`,
            );
        }

        // Wait for Primary
        console.log('Waiting for Primary...');
        await sleep(2000); // Give it a moment to elect

        // 3. Run Node Tests
        console.log(`Starting Node.js ${nodeVersion} test runner...`);
        const projectRoot = path.resolve(__dirname, '..');

        // We mount the project root.
        // WARNING: node_modules might be architecture dependent if using native addons (snappy, etc).
        // While mongodash dependencies seem mostly pure JS, `mongodb` driver might have optional deps.
        // Best practice is to install deps INSIDE container.
        // We will mount to /app, but use a separate internal /app/node_modules if we assume host is mac (arm64) and container might be linux/amd64 or similar.
        // However, standard node image is usually same arch as host.
        // To be safe and clean, we should run `npm ci` inside.

        // Command script
        const testScript = [
            'echo ">>> Inside Container Setup"',
            'npm install -g npm@11', // Same npm as CI; newer majors do not support every Node.js version in the matrix
            'npm ci',
            `npm install mongodb@${driverVersion}`,
            // package.json test:simple runs jest directly (ts-jest)
            'echo ">>> Running Tests"',
            // We need to point to the mongo container.
            // In CI we might use explicit hostname. in docker network it is the container name.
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
            `${projectRoot}:/app`,
            '-w',
            '/app',
            // '-e', 'CI=true', // Maybe?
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
