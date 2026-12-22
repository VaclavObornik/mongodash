import { SinonSandbox } from 'sinon';
import * as Mongodash from '../src';

/** Moves the clock of this process by `shiftMs` against the clock of the MongoDB server. Timers are not affected. */
export function shiftClientClock(sandbox: SinonSandbox, shiftMs: number) {
    return sandbox.useFakeTimers({ now: Date.now() + shiftMs, toFake: ['Date'], shouldAdvanceTime: true });
}

export async function getServerTime(mongodash: typeof Mongodash): Promise<number> {
    const { localTime } = await mongodash.getMongoClient().db().command({ hello: 1 });
    return localTime.getTime();
}

/** Lock expirations count from the later of the server clock and the clock of this process. */
export async function getLaterClock(mongodash: typeof Mongodash): Promise<number> {
    return Math.max(await getServerTime(mongodash), Date.now());
}
