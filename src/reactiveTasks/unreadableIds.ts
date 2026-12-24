import { Collection, Document } from 'mongodb';
import { EJSON, EXACT_IDS, replyWithin } from '../mongoCompatibility';

const toText = (id: unknown): string => EJSON.stringify([id], { relaxed: false });

/** The driver puts this character in place of bytes that are not valid UTF-8. An id can also really contain it. */
export const REPLACEMENT_CHARACTER = '\uFFFD';

export const canBeUnreadable = (id: unknown): boolean => toText(id).includes(REPLACEMENT_CHARACTER);

/** The ids that the server does not know in the form in which the driver has read them. */
export async function findUnreadableIds(sourceCollection: Collection<Document>, ids: unknown[]): Promise<unknown[]> {
    const suspects = ids.filter(canBeUnreadable);
    if (suspects.length === 0) return [];
    const found = await sourceCollection.find({ _id: { $in: suspects } } as Document, { projection: { _id: 1 }, ...EXACT_IDS, ...replyWithin() }).toArray();
    const foundTexts = new Set(found.map(({ _id }) => toText(_id)));
    return suspects.filter((id) => !foundTexts.has(toText(id)));
}
