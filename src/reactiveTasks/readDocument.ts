import { ClientSession, Collection, Document, FindOptions } from 'mongodb';
import { NEWEST_VERSION } from '../getCollection';
import { replyWithin } from '../mongoCompatibility';
import { FILTER_COLLATION, isContainer } from './queryFilter';

/** They mean the same in `aggregate()`. Every other option needs a `find()`. */
const COMMON_OPTIONS = [
    ...['session', 'readPreference', 'readConcern', 'maxTimeMS', 'timeoutMS', 'signal', 'comment', 'hint', 'let', 'allowDiskUse', 'batchSize'],
    ...['raw', 'fieldsAsRaw', 'promoteValues', 'promoteLongs', 'promoteBuffers', 'useBigInt64', 'bsonRegExp', 'enableUtf8Validation'],
];
/** They make no sense for one document. */
const IGNORED_OPTIONS = ['sort', 'skip', 'limit'];

const pick = (options: FindOptions, isPicked: (name: string) => boolean): FindOptions =>
    Object.fromEntries(Object.entries(options).filter(([name, value]) => value !== undefined && isPicked(name)));

/** `$project` does not know these parts of a projection, or reads them in another way. */
function isOnlyForFind(projection: unknown): boolean {
    return (
        !isContainer(projection) ||
        Object.entries(projection).some(([key, value]) => key === '$elemMatch' || key === '$slice' || (isContainer(value) && isOnlyForFind(value)))
    );
}

/** The transaction has its own read concern, and older drivers send another one along. */
const VIEW_OF_TRANSACTION = { readPreference: 'primary', readConcern: undefined } as const;
/** The server refuses the time of the snapshot with every other read concern. */
const VIEW_OF_SNAPSHOT = { readPreference: 'primary', readConcern: { level: 'snapshot' } } as const;

/**
 * For the document and the record of its task. With the read preference of the handler or the read concern of the client,
 * the server could still see the state before the task was planned, and the task would be skipped.
 */
function getView(session: ClientSession | undefined): FindOptions {
    if (session?.snapshotEnabled) return VIEW_OF_SNAPSHOT;
    return session?.inTransaction() ? VIEW_OF_TRANSACTION : NEWEST_VERSION;
}

/** Reads the document when it comes out of the stages. */
export async function readDocument(
    collection: Collection<Document>,
    id: unknown,
    stages: Document[],
    findOptions: FindOptions = {},
): Promise<Document | undefined> {
    const { projection = {}, ...callOptions } = pick(findOptions, (name) => !IGNORED_OPTIONS.includes(name));
    const options = { ...callOptions, ...getView(callOptions.session) };
    const commonOptions = { ...pick(options, (name) => COMMON_OPTIONS.includes(name)), collation: FILTER_COLLATION, ...replyWithin() };
    const read = async (project: Document): Promise<Document | undefined> => {
        const projectStages = Object.keys(project).length > 0 ? [{ $project: project }] : [];
        return (await collection.aggregate([...stages, ...projectStages], commonOptions).toArray())[0];
    };

    if (!isOnlyForFind(projection) && Object.keys(options).every((name) => COMMON_OPTIONS.includes(name))) {
        return read(projection as Document);
    }

    const found = await collection.find({ _id: id } as Document, { projection, ...options, limit: 2, ...replyWithin() }).toArray();
    // Checked after the read. Another version gets through only when the document changes and changes back in the meantime.
    if (!(await read({ _id: 1 }))) return undefined;
    if (found.length !== 1) {
        const names = Object.keys(findOptions).join(', ');
        throw new Error(`The document cannot be read with these options of getDocument(): ${names}. They select ${found.length} documents instead of one.`);
    }
    return found[0];
}
