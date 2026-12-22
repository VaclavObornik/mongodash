import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import * as ts from 'typescript';

const srcDir = path.resolve(__dirname, '../dashboard/src');
const dashboardRequire = createRequire(path.join(srcDir, '../package.json'));

export const vue = dashboardRequire('vue');

// vue-router loads ESM-only packages, which Jest can require only on Node 24.9 and newer.
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
export const canMountDashboard = nodeMajor > 24 || (nodeMajor === 24 && nodeMinor >= 9);

/** Runs the scripts of the dashboard views with the real router and store and without a DOM. Templates are not rendered. */
export async function mountDashboard(options: { url: string; modules: Record<string, unknown>; globals?: Record<string, unknown> }) {
    const { url, modules, globals = {} } = options;
    const vueRouter = dashboardRequire('vue-router');
    const { parse, compileScript } = dashboardRequire('vue/compiler-sfc');
    const views: Record<string, any> = {};

    const loadedModules = new Map<string, any>();
    const load = (file: string): any => {
        if (loadedModules.has(file)) return loadedModules.get(file);
        const isView = file.endsWith('.vue');
        const source = fs.readFileSync(file, 'utf8');
        const code = isView ? compileScript(parse(source).descriptor, { id: file, inlineTemplate: false }).content : source;
        const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
        const loaded: any = {};
        loadedModules.set(file, loaded);
        const requireModule = (request: string) => {
            if (request in modules) return modules[request];
            if (request === 'vue') return vue;
            if (request === 'vue-router') return { ...vueRouter, createWebHashHistory: vueRouter.createMemoryHistory };
            if (request.startsWith('../components/')) return {};
            return load([request, `${request}.ts`].map((name) => path.resolve(path.dirname(file), name)).find((name) => fs.existsSync(name))!);
        };
        const run = new Function('require', 'exports', ...Object.keys(globals), ts.transpileModule(code, { compilerOptions }).outputText);
        run(requireModule, loaded, ...Object.values(globals));
        if (isView) {
            const { setup } = loaded.default;
            loaded.default.render = () => null;
            loaded.default.setup = (props: unknown, context: unknown) => (views[path.basename(file)] = setup(props, context));
        }
        return loaded;
    };

    const noop = () => undefined;
    const createNode = () => ({ parent: null, getRootNode: () => 'root' });
    const { createApp } = vue.createRenderer({
        createElement: createNode,
        createText: createNode,
        createComment: createNode,
        insert: (node: any, parent: any) => (node.parent = parent),
        parentNode: (node: any) => node.parent,
        nextSibling: () => null,
        remove: noop,
        patchProp: noop,
        setText: noop,
        setElementText: noop,
    });

    const router = load(path.join(srcDir, 'router/index.ts')).default;
    const renderView = ({ Component }: any) => vue.h(vue.KeepAlive, null, () => Component && vue.h(Component));
    const app = createApp({ render: () => vue.h(vueRouter.RouterView, null, { default: renderView }) });
    app.use(router);
    await router.push(url);
    app.mount(createNode());

    const store = modules['../store'] ?? load(path.join(srcDir, 'store.ts'));
    return { router, views, store, unmount: () => app.unmount() as void };
}
