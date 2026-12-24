import { createServer, RequestListener } from 'http';
import { AddressInfo } from 'net';

/** Starts a server on a free port. `stop()` also closes the connections that are still open. */
export async function startHttpServer(listener: RequestListener) {
    const server = createServer(listener);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const stop = async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    };
    return { server, port, origin: `http://127.0.0.1:${port}`, stop };
}

export type HttpServer = Awaited<ReturnType<typeof startHttpServer>>;
