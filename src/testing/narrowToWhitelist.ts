import { Filter } from 'mongodb';
import { ReactiveTaskRecord } from '../reactiveTasks';
import { TaskMapEntry } from '../reactiveTasks/ReactiveTaskRegistry';
import { resolveWhitelistFilter, WhitelistRule } from './resolveWhitelistFilter';

/** Returns null when the whitelist leaves out all tasks of the collection. An empty whitelist leaves out nothing. */
export async function narrowToWhitelist(
    query: Filter<ReactiveTaskRecord>,
    whitelist: WhitelistRule[] | undefined,
    { sourceCollection }: Pick<TaskMapEntry, 'sourceCollection'>,
): Promise<Filter<ReactiveTaskRecord> | null> {
    if (!whitelist?.length) return query;

    const resolution = await resolveWhitelistFilter(whitelist, sourceCollection);
    if (resolution === 'skip') return null;
    return resolution === 'matchAll' ? query : { $and: [query, resolution] };
}
