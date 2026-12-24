import { Collection, Document, FindOptions } from 'mongodb';
import { BARRIER, FILTER_COLLATION, isContainer } from './queryFilter';

const MAX_ATTEMPTS = 10;

/** They mean the same in `aggregate()`. Every other option needs a `find()`. */
const COMMON_OPTIONS = [
    ...['session', 'readPreference', 'readConcern', 'maxTimeMS', 'timeoutMS', 'signal', 'comment', 'hint', 'let', 'allowDiskUse', 'batchSize'],
    ...['raw', 'fieldsAsRaw', 'promoteValues', 'promoteLongs', 'promoteBuffers', 'useBigInt64', 'bsonRegExp', 'enableUtf8Validation'],
];
/** They make no sense for one document. */
const IGNORED_OPTIONS = ['sort', 'skip', 'limit'];
/** The document must stay the same when it is sent back to the server. */
const LOSSLESS_OPTIONS = {
    raw: false,
    promoteValues: false,
    promoteLongs: false,
    promoteBuffers: false,
    useBigInt64: false,
    bsonRegExp: true,
    fieldsAsRaw: {},
};

const pick = (options: FindOptions, isPicked: (name: string) => boolean): FindOptions =>
    Object.fromEntries(Object.entries(options).filter(([name, value]) => value !== undefined && isPicked(name)));

/** `$project` does not know these parts of a projection, or reads them in another way. */
function isOnlyForFind(projection: unknown): boolean {
    return (
        !isContainer(projection) ||
        Object.entries(projection).some(([key, value]) => key === '$elemMatch' || key === '$slice' || (isContainer(value) && isOnlyForFind(value)))
    );
}

/** Reads the document that comes out of the stages. */
export async function readDocument(collection: Collection<Document>, stages: Document[], findOptions: FindOptions = {}): Promise<Document | undefined> {
    const { projection = {}, ...options } = pick(findOptions, (name) => !IGNORED_OPTIONS.includes(name));
    const commonOptions = { ...pick(options, (name) => COMMON_OPTIONS.includes(name)), collation: FILTER_COLLATION };

    if (!isOnlyForFind(projection) && Object.keys(options).every((name) => COMMON_OPTIONS.includes(name))) {
        const project = Object.keys(projection).length > 0 ? [{ $project: projection }] : [];
        return (await collection.aggregate([...stages, ...project], commonOptions).toArray())[0];
    }

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const [checked] = await collection.aggregate([...stages, BARRIER], { ...commonOptions, ...LOSSLESS_OPTIONS }).toArray();
        if (!checked) return undefined;

        const isSameVersion = { $expr: { $eq: ['$$ROOT', { $literal: checked }] } };
        const found = await collection.findOne({ _id: checked._id, ...isSameVersion }, { projection, ...options });
        if (found) return found;
    }
    throw new Error(`The document cannot be read with these options of getDocument(), or it changes all the time: ${Object.keys(findOptions).join(', ')}.`);
}
