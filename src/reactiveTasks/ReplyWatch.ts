import { getRealTime } from '../getRealTime';

/** Measures how long a piece of work has been waiting for the server. */
export class ReplyWatch {
    private lastReplyAt: number | null = null;

    /** Also called when the work begins. */
    public noteReply(): void {
        this.lastReplyAt = getRealTime();
    }

    public end(): void {
        this.lastReplyAt = null;
    }

    public get silentMs(): number {
        return this.lastReplyAt === null ? 0 : getRealTime() - this.lastReplyAt;
    }
}
