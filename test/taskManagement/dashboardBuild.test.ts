import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const rootDir = path.resolve(__dirname, '../../');

function snapshot(dir: string): Record<string, string> {
    if (!fs.existsSync(dir)) return {};
    return Object.fromEntries(
        fs
            .readdirSync(dir, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => path.join(entry.parentPath, entry.name))
            .map((file) => [file, `${fs.statSync(file).mtimeMs} ${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`]),
    );
}

describe('Dashboard Build Verification', () => {
    let outDir: string;

    beforeEach(() => {
        outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mongodash-dashboard-'));
    });

    afterEach(() => {
        fs.rmSync(outDir, { recursive: true, force: true });
    });

    it('should build the dashboard and write neither to dist nor next to the vite config', async () => {
        const distDir = path.join(rootDir, 'dist');
        const before = snapshot(distDir);

        await execFileAsync('npm', ['run', 'build', '--prefix', 'dashboard', '--', '--outDir', outDir], {
            cwd: rootDir,
            timeout: 60000,
            env: { ...process.env, NODE_ENV: 'production' },
        }).catch((error) => {
            throw new Error(`Dashboard build failed: ${error.message}\n${error.stdout}`);
        });

        const page = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
        expect(page).toContain('<div id="app">');
        expect(page).toContain('<title>Mongodash Task Management</title>');
        expect(snapshot(distDir)).toEqual(before);
        // Vite takes a .js config before the .ts one, so a copy would hide every later change.
        expect(fs.existsSync(path.join(rootDir, 'dashboard/vite.config.js'))).toBe(false);
    }, 60000);
});
