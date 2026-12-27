/**
 * Checks the documentation. Needs the built site: `npm run docs:build && npm run docs:check`.
 * - Every TypeScript example with an `import` compiles against the source code.
 * - Every link to a page or a heading leads somewhere, including those in the README, the changelog and the error messages of the library.
 * - The API reference names every export, and the README has the same examples as the pages.
 */
const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const moved = require('../docs/.vitepress/moved.json');

const ROOT = path.join(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const SITE = path.join(DOCS, '.vitepress/dist');
const BASE = '/mongodash/';
const SITE_URL = `https://vaclavobornik.github.io${BASE}`;
const ENTRY_POINTS = { mongodash: 'src/index.ts', 'mongodash/testing': 'src/testing/index.ts' };

const problems = [];
const report = (place, message) => problems.push(`${place}: ${message}`);

const listFiles = (directory, extension) =>
    fs
        .readdirSync(directory, { recursive: true })
        .map((name) => path.join(directory, name))
        .filter((file) => file.endsWith(extension));
const relative = (file) => path.relative(ROOT, file);
const markdownFiles = [path.join(ROOT, 'README.md'), ...listFiles(DOCS, '.md').filter((file) => !file.includes('.vitepress'))];

function findExamples(file) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const examples = [];
    let current;
    lines.forEach((line, index) => {
        const fence = /^(\s*)```(\w*)/.exec(line);
        if (!fence) {
            current?.code.push(line);
        } else if (current) {
            examples.push(current);
            current = undefined;
        } else {
            current = { language: fence[2], line: index + 1, code: [] };
        }
    });
    return examples.filter(({ language, code }) => /^(ts|typescript)$/.test(language) && code.some((line) => /^\s*import\b/.test(line)));
}

function checkExamples() {
    const virtualFiles = new Map();
    for (const file of markdownFiles) {
        for (const { line, code } of findExamples(file)) {
            // The empty lines keep the line numbers of the Markdown file.
            virtualFiles.set(`${file}.${line}.ts`, '\n'.repeat(line) + code.join('\n'));
        }
    }

    const options = {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        moduleDetection: ts.ModuleDetectionKind.Force,
        target: ts.ScriptTarget.ES2022,
        lib: ['lib.es2022.d.ts'],
        types: ['node', 'jest'],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        esModuleInterop: true,
        paths: Object.fromEntries(Object.entries(ENTRY_POINTS).map(([name, file]) => [name, [path.join(ROOT, file)]])),
    };
    const host = ts.createCompilerHost(options);
    const { fileExists, readFile, getSourceFile } = host;
    host.fileExists = (name) => virtualFiles.has(name) || fileExists(name);
    host.readFile = (name) => virtualFiles.get(name) ?? readFile(name);
    host.getSourceFile = (name, target, ...rest) =>
        virtualFiles.has(name) ? ts.createSourceFile(name, virtualFiles.get(name), target, true) : getSourceFile(name, target, ...rest);

    const program = ts.createProgram([...virtualFiles.keys(), path.join(__dirname, 'docs-examples.d.ts')], options, host);
    for (const name of virtualFiles.keys()) {
        const sourceFile = program.getSourceFile(name);
        for (const { start, messageText } of [...program.getSyntacticDiagnostics(sourceFile), ...program.getSemanticDiagnostics(sourceFile)]) {
            const line = sourceFile.getLineAndCharacterOfPosition(start).line + 1;
            report(`${relative(name).replace(/\.\d+\.ts$/, '')}:${line}`, ts.flattenDiagnosticMessageText(messageText, '\n  '));
        }
    }
    return { program, count: virtualFiles.size };
}

function checkApiReference(program) {
    const reference = fs.readFileSync(path.join(DOCS, 'reference/api.md'), 'utf8');
    const checker = program.getTypeChecker();
    for (const [name, file] of Object.entries(ENTRY_POINTS)) {
        const symbol = checker.getSymbolAtLocation(program.getSourceFile(path.join(ROOT, file)));
        for (const { escapedName } of checker.getExportsOfModule(symbol)) {
            const internal = escapedName.startsWith('_') || escapedName === 'default';
            if (!internal && !new RegExp(`\\b${escapedName}\\b`).test(reference)) {
                report('docs/reference/api.md', `The export ${escapedName} of ${name} is missing.`);
            }
        }
    }
}

/** The README repeats a few examples of the documentation, and both must stay the same. */
function checkReadme() {
    const pages = ['index.md', 'initialization.md', 'ai-agents.md'].map((page) => fs.readFileSync(path.join(DOCS, page), 'utf8')).join('\n');
    for (const [example] of fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').matchAll(/^```\w+\n[\s\S]*?^```$/gm)) {
        if (!pages.includes(example)) report('README.md', `This example differs from the documentation:\n${example}`);
    }
    for (const [, target] of fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').matchAll(/\]\((?!https?:)([^)#]+)\)/g)) {
        if (!fs.existsSync(path.join(ROOT, target))) report('README.md', `The file ${target} does not exist.`);
    }
}

function checkLinks() {
    const headings = new Map();
    const pages = listFiles(SITE, '.html').map((file) => {
        const url = `/${path.relative(SITE, file).replace(/(^|\/)index\.html$|\.html$/, '$1')}`;
        const html = fs.readFileSync(file, 'utf8');
        headings.set(url, new Set([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id)));
        return { file, url, html };
    });

    const checkUrl = (place, url) => {
        const [page, hash] = decodeURI(url).split('#');
        const ids = headings.get(page) ?? headings.get(`${page}/`);
        if (!ids) {
            if (!fs.existsSync(path.join(SITE, page))) report(place, `The page ${page} does not exist.`);
        } else if (hash && !ids.has(hash)) {
            report(place, `The page ${page} has no heading #${hash}.`);
        }
    };

    for (const { file, url: pageUrl, html } of pages) {
        const links = [...html.matchAll(/<a [^>]*href="([^"]+)"/g)].map(([, link]) => new URL(link, SITE_URL + pageUrl.slice(1)).href);
        for (const url of new Set(links)) {
            if (url.startsWith(SITE_URL)) checkUrl(relative(file), url.slice(SITE_URL.length - 1));
        }
    }
    for (const [from, to] of Object.entries(moved)) {
        const [page, hash] = from.split('#');
        if (headings.get(page)?.has(hash)) report('docs/.vitepress/moved.json', `The heading ${from} still exists.`);
        checkUrl('docs/.vitepress/moved.json', to);
    }
    for (const [, page] of fs.readFileSync(path.join(DOCS, 'AGENTS.md'), 'utf8').matchAll(/`([\w/-]+\.md)`/g)) {
        if (!fs.existsSync(path.join(DOCS, page))) report('docs/AGENTS.md', `The file ${page} does not exist.`);
    }

    const sources = ['src', 'dashboard/src'].flatMap((directory) => [
        ...listFiles(path.join(ROOT, directory), '.ts'),
        ...listFiles(path.join(ROOT, directory), '.vue'),
    ]);
    for (const file of [...sources, path.join(ROOT, 'README.md'), path.join(ROOT, 'CHANGELOG.md')]) {
        for (const [url] of fs.readFileSync(file, 'utf8').matchAll(new RegExp(`${SITE_URL}[\\w/#.-]*`, 'g'))) {
            const address = url.replace(/\.$/, '').slice(SITE_URL.length - 1);
            checkUrl(relative(file), moved[address] ?? address);
        }
    }
    return pages.length;
}

const { program, count } = checkExamples();
checkApiReference(program);
checkReadme();
const pageCount = checkLinks();

if (problems.length) {
    console.error(problems.join('\n'));
    console.error(`\n${problems.length} problems in the documentation.`);
    process.exitCode = 1;
} else {
    console.log(`The documentation is fine: ${count} examples, ${pageCount} pages.`);
}
