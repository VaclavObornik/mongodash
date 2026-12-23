import { getMongoClient } from '../getMongoClient';
import { TaskMapEntry } from './ReactiveTaskRegistry';

/** The server answers a waiting change stream every second. Shorter operations do not explain a long silence either. */
const LONG_OPERATION_MICROS = 1_500_000;

/** Tells a slow operation of the planner from one whose request or reply got lost. Returns undefined when that is not known. */
export async function isPlannerOperationRunning(entries: TaskMapEntry[], globalsNamespace: string): Promise<boolean | undefined> {
    const [first] = entries;
    const { mode } = first.tasksCollection.readPreference ?? {};
    // The primary does not know what its secondaries are reading.
    if (mode && mode !== 'primary') return undefined;

    const operations = await getMongoClient()
        .db('admin')
        .aggregate([
            { $currentOp: { allUsers: false } },
            {
                $match: {
                    active: true,
                    microsecs_running: { $gte: LONG_OPERATION_MICROS },
                    $or: [
                        {
                            ns: {
                                $in: [globalsNamespace, `${first.sourceCollection.dbName}.$cmd.aggregate`, ...entries.map((e) => e.tasksCollection.namespace)],
                            },
                        },
                        // The app can have slow queries of its own there.
                        { ns: { $in: entries.map((e) => e.sourceCollection.namespace) }, 'command.pipeline.$merge': { $exists: true } },
                    ],
                },
            },
            { $limit: 1 },
        ])
        .toArray();
    return operations.length > 0;
}
