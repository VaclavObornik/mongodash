import { calculateObjectSize } from '../mongoCompatibility';
import { isRefusedByServer } from './serverErrors';

/** A command must stay below 16 MB, and the filters need some of it. */
const MAX_IDS_BYTES = 8 * 1024 * 1024;
/** With more of them in one batch, the task itself is broken, and the search for them would hold back the other tasks. */
export const MAX_REFUSED_DOCUMENTS = 10;

export function splitIds(ids: unknown[], repetitions = 1): unknown[][] {
    if (ids.length <= 1 || calculateObjectSize({ ids }) * repetitions <= MAX_IDS_BYTES) return [ids];
    const middle = Math.ceil(ids.length / 2);
    return [...splitIds(ids.slice(0, middle), repetitions), ...splitIds(ids.slice(middle), repetitions)];
}

export interface RefusedId {
    id: unknown;
    error: Error;
}

/**
 * Does the work for all the ids except those that the server refuses, by halving what it refuses.
 *
 * @returns The refused ids. Null when a part of the work is not done: there are more of them than the limit,
 * the ids are not the reason of the refusal, or the work was stopped.
 * @throws A temporary error.
 */
export async function findRefusedIds(
    ids: unknown[],
    work: (ids: unknown[]) => Promise<unknown>,
    limit: number,
    shouldStop: () => boolean = () => false,
): Promise<RefusedId[] | null> {
    const findRefusal = (part: unknown[]): Promise<Error | null> =>
        work(part).then(
            () => null,
            (error) => {
                if (!isRefusedByServer(error)) throw error;
                return error as Error;
            },
        );

    const suspects: unknown[] = [];
    const parts = [ids];
    while (parts.length > 0) {
        if (shouldStop()) return null;
        const part = parts.pop()!;
        if (!(await findRefusal(part))) continue;
        if (part.length > 1) {
            const middle = Math.ceil(part.length / 2);
            parts.push(part.slice(middle), part.slice(0, middle));
        } else {
            suspects.push(part[0]);
            if (suspects.length > limit) return null;
        }
    }
    // Tells a refused id from a server that has refused everything for a while.
    if (suspects.length > 0 && (await findRefusal([]))) return null;
    const refused: RefusedId[] = [];
    for (const id of suspects) {
        if (shouldStop()) return null;
        const error = await findRefusal([id]);
        if (error) refused.push({ id, error });
    }
    return refused;
}
