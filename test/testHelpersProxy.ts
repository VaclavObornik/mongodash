import { AddressInfo, connect, createServer, Server, Socket } from 'net';
import { waitUntil } from './testHelpers';
const { getConnectionString } = require('../tools/testingDatabase');

type Matcher = (data: Buffer) => boolean;

/** Forwards to the testing MongoDB. Can cut the connection that sends a given command, and stop answering. */
export class FaultyProxy {
    public cuts = 0;
    private readonly target = new URL(getConnectionString());
    private readonly sockets = new Set<Socket>();
    private readonly server: Server;
    private shouldCut: Matcher | null = null;
    private keepCutting = false;
    private paused = false;
    private waiting: (() => void)[] = [];

    constructor() {
        this.server = createServer((client) => {
            const upstream = connect(Number(this.target.port), this.target.hostname);
            const close = () => {
                client.destroy();
                upstream.destroy();
            };
            for (const socket of [client, upstream]) {
                this.sockets.add(socket);
                socket.on('error', close).on('close', close);
            }
            client.on('data', (data) => {
                if (this.shouldCut?.(data as Buffer)) {
                    if (!this.keepCutting) this.shouldCut = null;
                    this.cuts++;
                    close();
                    return;
                }
                this.pass(() => upstream.write(data));
            });
            upstream.on('data', (data) => this.pass(() => client.write(data)));
        });
    }

    /** Returns the connection string of the proxy. */
    public async start(): Promise<string> {
        await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
        return `mongodb://127.0.0.1:${(this.server.address() as AddressInfo).port}${this.target.pathname}?directConnection=true`;
    }

    public stop(): void {
        this.server.close();
        this.sockets.forEach((socket) => socket.destroy());
    }

    /** Cuts one connection, and resolves when that has happened. */
    public async cutNext(command: string | Matcher): Promise<void> {
        const { cuts } = this;
        this.shouldCut = toMatcher(command);
        await waitUntil(() => this.cuts > cuts, { intervalMs: 5, message: `a connection was cut by ${command}` });
    }

    public cutEvery(command: string | null): void {
        this.shouldCut = command === null ? null : toMatcher(command);
        this.keepCutting = command !== null;
    }

    /** Keeps the connections open, but nothing gets through until resume(). */
    public pause(): void {
        this.paused = true;
    }

    public resume(): void {
        this.paused = false;
        this.waiting.splice(0).forEach((send) => send());
    }

    private pass(send: () => void): void {
        if (this.paused) {
            this.waiting.push(send);
        } else {
            send();
        }
    }
}

function toMatcher(command: string | Matcher): Matcher {
    return typeof command === 'string' ? (data) => data.includes(command) : command;
}
