import { ResumeToken, Timestamp } from 'mongodb';

/** The type byte of a timestamp, its seconds and its increment. The token of an idle stream begins like this too. */
const TIME_AT_START = /^82([0-9A-F]{8})([0-9A-F]{8})/i;

/** The exact time of the position that a token stands for, or null when the token does not contain it. */
export function getTokenTime(token: ResumeToken | undefined): Timestamp | null {
    const data = (token as { _data?: unknown } | null | undefined)?._data;
    const parts = typeof data === 'string' ? TIME_AT_START.exec(data) : null;
    return parts && new Timestamp({ t: parseInt(parts[1], 16), i: parseInt(parts[2], 16) });
}
