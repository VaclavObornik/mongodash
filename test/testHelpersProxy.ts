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
    private shouldSilence: Matcher | null = null;
    private silenced: (() => void)[] | null = null;
    private isDelayed: Matcher = () => false;
    private delayMs = 0;

    constructor() {
        this.server = createServer((client) => {
            const upstream = connect(Number(this.target.port || 27017), this.target.hostname);
            const close = () => {
                client.destroy();
                upstream.destroy();
            };
            for (const socket of [client, upstream]) {
                this.sockets.add(socket);
                socket.on('error', close).on('close', close);
            }
            let isSilent = false;
            let replyDelayMs = 0;
            const forward = (send: () => void) => {
                if (isSilent && this.silenced) this.silenced.push(send);
                else this.pass(send);
            };
            client.on('data', (data) => {
                replyDelayMs = this.isDelayed(data as Buffer) ? this.delayMs : 0;
                if (this.shouldSilence?.(data as Buffer)) {
                    this.shouldSilence = null;
                    this.silenced = [];
                    isSilent = true;
                }
                if (this.shouldCut?.(data as Buffer)) {
                    if (!this.keepCutting) this.shouldCut = null;
                    this.cuts++;
                    close();
                    return;
                }
                forward(() => upstream.write(data));
            });
            upstream.on('data', (data) => {
                const reply = () => forward(() => client.write(data));
                if (replyDelayMs > 0) setTimeout(reply, replyDelayMs);
                else reply();
            });
        });
    }

    /** Returns the connection string of the proxy. */
    public async start(): Promise<string> {
        await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
        const uri = new URL(this.target.href);
        uri.host = `127.0.0.1:${(this.server.address() as AddressInfo).port}`;
        uri.searchParams.delete('replicaSet');
        uri.searchParams.set('directConnection', 'true');
        return uri.href;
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

    public cutEvery(command: string | Matcher | null): void {
        this.shouldCut = command === null ? null : toMatcher(command);
        this.keepCutting = command !== null;
    }

    /** Cuts all connections, and every new one until the returned function is called. */
    public goAway(): () => void {
        this.cutEvery(() => true);
        this.sockets.forEach((socket) => socket.destroy());
        return () => this.cutEvery(null);
    }

    /** Nothing gets through the connection that sends this command, until wake(). Resolves when that has happened. */
    public async silenceNext(command: string | Matcher): Promise<void> {
        this.shouldSilence = toMatcher(command);
        await waitUntil(() => this.shouldSilence === null, { timeoutMs: 20_000, intervalMs: 5, message: `a connection was silenced by ${command}` });
    }

    /** The server carries out these commands at once, but its replies come late. */
    public delayReplies(command: string | Matcher, delayMs: number): void {
        this.isDelayed = toMatcher(command);
        this.delayMs = delayMs;
    }

    public wake(): void {
        const silenced = this.silenced ?? [];
        this.silenced = null;
        silenced.forEach((send) => send());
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
