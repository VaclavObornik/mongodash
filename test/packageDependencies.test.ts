import { readdirSync, readFileSync } from 'fs';
import { builtinModules } from 'module';
import { join } from 'path';

const ROOT = join(__dirname, '..');

it('the library imports only modules that npm installs with it', () => {
    const { dependencies, peerDependencies } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const files = readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
    const imported = files.flatMap((file) =>
        Array.from(
            readFileSync(join(ROOT, 'src', file), 'utf8').matchAll(/(?:^(?:import |export |\}).*from |^import |require\()'([^.'][^']*)'/gm),
            ([, name]) => name,
        ),
    );

    expect(imported).toContain('mongodb');
    const installed = [...builtinModules, ...Object.keys(dependencies), ...Object.keys(peerDependencies)];
    expect([...new Set(imported)].filter((name) => !installed.includes(name))).toEqual([]);
});
