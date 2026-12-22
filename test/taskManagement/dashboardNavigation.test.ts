import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import * as ts from 'typescript';
import { waitUntil } from '../../src/testing/waitUntil';

const srcDir = path.resolve(__dirname, '../../dashboard/src');
const dashboardRequire = createRequire(path.join(srcDir, '../package.json'));

// vue-router loads ESM-only packages, which Jest can require only on Node 24.9 and newer.
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
const canRequireEsm = nodeMajor > 24 || (nodeMajor === 24 && nodeMinor >= 9);

describe('Dashboard navigation (view scripts with the real router, without a DOM)', () => {
    if (!canRequireEsm) {
        it.skip('needs a Node.js version where Jest can require ESM', () => undefined);
        return;
    }

    const vue = dashboardRequire('vue');
    const vueRouter = dashboardRequire('vue-router');
    const { parse, compileScript } = dashboardRequire('vue/compiler-sfc');

    let startedRequests: number;
    let finishedRequests: number;
    let views: Record<string, any>;
    let refreshTrigger: { value: number };
    let router: any;
    let app: any;

    const respond = async () => {
        startedRequests++;
        await new Promise((resolve) => setImmediate(resolve));
        finishedRequests++;
        return { items: [], total: 0 };
    };

    const load = (file: string): any => {
        const isView = file.endsWith('.vue');
        const source = fs.readFileSync(file, 'utf8');
        const code = isView ? compileScript(parse(source).descriptor, { id: file, inlineTemplate: false }).content : source;
        const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
        const exports: any = {};
        new Function('require', 'exports', ts.transpileModule(code, { compilerOptions }).outputText)((request: string) => {
            if (request === 'vue') return vue;
            if (request === 'vue-router') return { ...vueRouter, createWebHashHistory: vueRouter.createMemoryHistory };
            if (request === '../api') return { api: { cron: { list: respond }, reactive: { list: respond } } };
            if (request === '../store') return { refreshState: { trigger: refreshTrigger } };
            if (request.startsWith('../components/')) return {};
            return load([request, `${request}.ts`].map((name) => path.resolve(path.dirname(file), name)).find((name) => fs.existsSync(name))!);
        }, exports);
        if (isView) {
            const { setup } = exports.default;
            exports.default.render = () => null;
            exports.default.setup = (props: unknown, context: unknown) => (views[path.basename(file)] = setup(props, context));
        }
        return exports;
    };

    const settled = (url: string) =>
        waitUntil(() => startedRequests === finishedRequests && router.currentRoute.value.fullPath === url, {
            timeoutMs: 3000,
            pollIntervalMs: 5,
            stabilityDurationMs: 50,
        });

    const open = async (url: string) => {
        await router.push(url);
        await settled(url);
    };

    const cronFilter = () => views['CronView.vue'].filter;
    const reactiveFilters = () => views['ReactiveView.vue'].filters;

    beforeEach(async () => {
        startedRequests = 0;
        finishedRequests = 0;
        views = {};
        refreshTrigger = vue.ref(0);
        router = load(path.join(srcDir, 'router/index.ts')).default;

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
        const renderView = ({ Component }: any) => vue.h(vue.KeepAlive, null, () => Component && vue.h(Component));
        app = createApp({ render: () => vue.h(vueRouter.RouterView, null, { default: renderView }) });
        app.use(router);
        await router.push('/');
        app.mount(createNode());
        await settled('/reactive');
    });

    afterEach(() => app.unmount());

    it('keeps the filter of a cron task opened from the reactive tasks', async () => {
        await open('/cron?filter=cleanup');
        expect(cronFilter().value).toBe('cleanup');
        await open('/cron?filter=nightly-report');
        expect(cronFilter().value).toBe('nightly-report');
        await open('/cron');
        expect(cronFilter().value).toBe('');
    });

    it('keeps the filters when going back and forward', async () => {
        await open('/reactive?collection=orders');
        await open('/cron?filter=cleanup');
        router.back();
        await settled('/reactive?collection=orders');
        expect(reactiveFilters().collection).toBe('orders');
        router.forward();
        await settled('/cron?filter=cleanup');
        expect(cronFilter().value).toBe('cleanup');
    });

    it('keeps the cron filter during an auto refresh', async () => {
        await open('/cron?filter=cleanup');
        const requestsBefore = startedRequests;
        refreshTrigger.value++;
        await waitUntil(() => startedRequests > requestsBefore);
        await settled('/cron?filter=cleanup');
    });

    it('keeps the reactive filter when a cron search was still pending', async () => {
        await open('/cron');
        cronFilter().value = 'night';
        await router.push('/reactive?task=send-email');
        await views['CronView.vue'].loadData();
        await settled('/reactive?task=send-email');
        await open('/cron');
        expect(cronFilter().value).toBe('');
    });
});
