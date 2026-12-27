/** Names that the examples in the documentation use without a definition: the reader's own code and packages. */
declare module 'mongoose';
declare module 'express' {
    type Handler = (req: any, res: any, next: () => void) => unknown;
    export default function express(): Record<'use' | 'get' | 'post' | 'all', (path: string | Handler, ...handlers: Handler[]) => void> & { listen: any };
}
declare module 'koa' {
    export default class Koa {
        use(middleware: (ctx: any, next: () => Promise<void>) => unknown): void;
        listen: any;
    }
}
declare module 'fastify' {
    type Handler = (request: any, reply: any) => unknown;
    export default function Fastify(): Record<'get' | 'post' | 'all', (path: string, options: object, handler: Handler) => void> & { listen: any };
}
declare const billing: any;
declare const mailer: any;
declare const storage: any;
declare const createExport: any;
declare const chat: any;
declare const createDailyReport: any;
declare const normalizePhone: any;
declare const requireAdmin: any;
declare const isAdmin: any;
declare const logger: any;
declare const alerts: any;
declare const crm: any;
declare const readSupplierFile: any;
declare const mergeItems: any;
declare const fetchRates: any;
declare const shop: any;
declare const recalculateRating: any;
declare const erp: any;
declare const cache: any;
declare const deleteOldCarts: any;
declare const server: any;
declare const registerTasks: any;
declare const warehouse: any;
declare const createAvatar: any;
declare const getBalance: any;
declare const userId: any;
declare const syncUser: any;
declare module '*/src/tasks' {
    export const registerTasks: any;
    export const syncUser: any;
}
declare const orderId: any;
declare const importStock: any;
