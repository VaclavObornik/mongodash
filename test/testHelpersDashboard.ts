import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import * as ts from 'typescript';

const srcDir = path.resolve(__dirname, '../dashboard/src');
const dashboardRequire = createRequire(path.join(srcDir, '../package.json'));

// vue-router and happy-dom are ESM-only packages, which Jest can require only on Node 24.9 and newer.
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
export const canMountDashboard = nodeMajor > 24 || (nodeMajor === 24 && nodeMinor >= 9);

// Vue and the router look for the DOM when they are loaded.
export const page = canMountDashboard && new (dashboardRequire('happy-dom').Window)({ url: 'http://localhost/dashboard' });
if (page) {
    const { document, history, Document, Element, ShadowRoot, SVGElement } = page;
    Object.assign(globalThis, { window: page, document, history, Document, Element, ShadowRoot, SVGElement });
}

export const vue = dashboardRequire('vue');
// Together with Vue, because the router must not get another copy of it after `jest.resetModules()`.
const vueRouter = canMountDashboard && dashboardRequire('vue-router');

/** Renders the whole dashboard, with its real templates, router and store, into a light DOM. `views` are the script parts of the opened views. */
export async function mountDashboard(options: { url: string; globals: { fetch: unknown } & Record<string, unknown> }) {
    const { parse, compileScript, compileTemplate } = dashboardRequire('vue/compiler-sfc');
    const views: Record<string, any> = {};
    const globals = {
        window: page,
        navigator: page.navigator,
        localStorage: page.localStorage,
        sessionStorage: page.sessionStorage,
        setInterval: () => undefined,
        ...options.globals,
    };

    const compileVue = (file: string, source: string): string => {
        const { descriptor } = parse(source, { filename: file });
        const { content, bindings } = compileScript(descriptor, { id: file });
        const compilerOptions = { bindingMetadata: bindings, expressionPlugins: ['typescript'] };
        const { code, errors } = compileTemplate({ source: descriptor.template.content, filename: file, id: file, compilerOptions });
        if (errors.length > 0) throw errors[0];
        return `${content}\n${code}`;
    };

    const findFile = (directory: string, request: string) =>
        [request, `${request}.ts`, `${request}/index.ts`]
            .map((name) => path.resolve(directory, name))
            .find((name) => fs.existsSync(name) && fs.statSync(name).isFile())!;
    const loadedModules = new Map<string, any>();
    const load = (file: string): any => {
        if (loadedModules.has(file)) return loadedModules.get(file);
        const source = fs.readFileSync(file, 'utf8');
        const code = file.endsWith('.vue') ? compileVue(file, source) : source;
        const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
        const loaded: any = {};
        loadedModules.set(file, loaded);
        const requireModule = (request: string) => {
            if (request === 'vue') return vue;
            if (request === 'vue-router') return { ...vueRouter, createWebHashHistory: vueRouter.createMemoryHistory };
            return request.startsWith('.') ? load(findFile(path.dirname(file), request)) : dashboardRequire(request);
        };
        const run = new Function('require', 'exports', ...Object.keys(globals), ts.transpileModule(code, { compilerOptions }).outputText);
        run(requireModule, loaded, ...Object.values(globals));
        if (file.endsWith('.vue')) loaded.default.render = loaded.render;
        if (file.startsWith(path.join(srcDir, 'views'))) {
            const { setup } = loaded.default;
            loaded.default.setup = (props: unknown, context: unknown) => (views[path.basename(file)] = setup(props, context));
        }
        return loaded;
    };

    const router = load(path.join(srcDir, 'router/index.ts')).default;
    const app = vue.createApp(load(path.join(srcDir, 'App.vue')).default);
    const warnings: string[] = [];
    app.config.warnHandler = (message: string) => void warnings.push(message);
    // An installed router without a route would open its start page first.
    await router.push(options.url);
    app.use(router);
    const root = page.document.createElement('div');
    page.document.body.append(root);
    app.mount(root);

    const unmount = () => {
        app.unmount();
        root.remove();
        page.localStorage.clear();
        page.sessionStorage.clear();
    };
    const loadModule = (name: string) => load(path.join(srcDir, name));
    const { notices } = loadModule('notices.ts');
    const shownNotices = () => notices.value.map(({ kind, text }: { kind: string; text: string }) => [kind, text]);
    return { router, views, store: loadModule('store.ts'), shownNotices, root, loadModule, warnings, unmount };
}
