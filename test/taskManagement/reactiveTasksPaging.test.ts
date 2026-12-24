import { getNewInstance, Instance } from '../testHelpers';

const RECORDS_PER_TASK = 20;
const WAITING_PER_TASK = 5;

describe('paging of getReactiveTasks', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let returnedRecords: object[];

    beforeAll(async () => {
        instance = getNewInstance();
        mongodash = instance.mongodash;
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined, clientOptions: { monitorCommands: true } });

        for (const name of ['a', 'b', 'c']) {
            await mongodash.reactiveTask({ task: name, collection: name, filter: {}, handler: async () => undefined });
            await mongodash.getCollection(`${name}_tasks`).insertMany(
                Array.from({ length: RECORDS_PER_TASK }, (_, i) => {
                    const waiting = i >= RECORDS_PER_TASK - WAITING_PER_TASK;
                    return {
                        task: name,
                        sourceDocId: `${name}${i}`,
                        status: waiting ? 'pending' : 'completed',
                        nextRunAt: waiting ? new Date(i * 1000) : null,
                        lastObservedValues: { text: 'a watched value' },
                        ...(waiting ? {} : { skippedValues: { text: 'a watched value' } }),
                    };
                }),
            );
        }
        mongodash.getMongoClient().on('commandSucceeded', ({ reply }: any) => {
            const documents = [...(reply?.cursor?.firstBatch ?? []), ...(reply?.cursor?.nextBatch ?? [])];
            returnedRecords.push(...documents.filter((doc) => doc.sourceDocId));
        });
    });

    beforeEach(() => {
        returnedRecords = [];
    });

    afterAll(() => instance.cleanUpInstance());

    const ids = (items: { sourceDocId: unknown }[]) => items.map(({ sourceDocId }) => sourceDocId);

    describe.each([
        ['one collection', { task: 'a' }, RECORDS_PER_TASK],
        ['several collections', {}, 3 * RECORDS_PER_TASK],
    ])('with tasks in %s', (_name, query, count) => {
        const list = (pagination: any) => mongodash.getReactiveTasks(query, pagination);

        it.each([
            ['nextRunAt', 1],
            ['nextRunAt', -1],
            ['status', 1],
            ['task', -1],
            ['_id', -1],
        ] as const)('returns every record exactly once across the pages (by %s, %d)', async (field, direction) => {
            const sort = { field, direction };
            const paged = [];
            for (let skip = 0; skip < count; skip += 7) {
                paged.push(...(await list({ limit: 7, skip, sort })).items);
            }
            expect(ids(paged)).toEqual(ids((await list({ limit: 0, sort })).items));
            expect(new Set(ids(paged)).size).toBe(count);
        });

        it.each([0, count - 5, 1_000_000_000])('reads only the requested page from the database (skip %d)', async (skip) => {
            const { items, total } = await list({ limit: 10, skip });
            expect(total).toBe(count);
            expect(items).toHaveLength(Math.max(0, Math.min(10, count - skip)));
            expect(returnedRecords).toHaveLength(items.length);
        });

        it('does not load the watched values for the list of the dashboard', async () => {
            const { items } = await new mongodash.OperationalTaskController(mongodash._scheduler).getReactiveTasks({ ...query, limit: 10 });
            expect(items).toHaveLength(10);
            expect(returnedRecords).toHaveLength(10);
            for (const record of returnedRecords) {
                expect(record).not.toHaveProperty('lastObservedValues');
                expect(record).not.toHaveProperty('skippedValues');
            }
        });

        it.each<[string, any, number]>([
            ['no pagination', undefined, Math.min(50, count)],
            ['limit 0', { limit: 0 }, count],
            ['limit 0 with skip', { limit: 0, skip: 3 }, count - 3],
            ['limit Infinity', { limit: Infinity }, count],
            ['limit NaN', { limit: NaN }, count],
            ['limit 2.9', { limit: 2.9 }, 2],
            ['limit "5"', { limit: '5' }, 5],
            ['limit -3', { limit: -3 }, 3],
            ['limit -3 with skip', { limit: -3, skip: count - 2 }, 2],
            ['limit -Infinity', { limit: -Infinity }, count],
            ['skip NaN', { limit: 0, skip: NaN }, count],
            ['skip 2.9', { limit: 0, skip: 2.9 }, count - 2],
            ['skip "5"', { limit: 0, skip: '5' }, count - 5],
            ['skip Infinity', { skip: Infinity }, 0],
            ['null values', { limit: null, skip: null }, Math.min(50, count)],
        ])('handles %s', async (_case, pagination, expected) => {
            const { items, total } = await list(pagination);
            expect(items).toHaveLength(expected);
            expect(total).toBe(count);
        });

        it('reads a value that is a getter of a class', async () => {
            class SecondPage {
                limit = 5;
                get skip() {
                    return this.limit;
                }
            }
            const { items, offset } = await list(new SecondPage());
            expect(offset).toBe(5);
            expect(items).toEqual((await list({ limit: 5, skip: 5 })).items);
        });

        it.each([
            [1, 1],
            ['1', 1],
            ['asc', 1],
            ['ASC', 1],
            ['ascending', 1],
            [undefined, 1],
            [null, 1],
            [-1, -1],
            ['-1', -1],
            ['desc', -1],
            ['Desc', -1],
            ['descending', -1],
        ])('sorts by the direction %p', async (direction: any, expected) => {
            const { items } = await list({ limit: 0, sort: { field: 'sourceDocId', direction } });
            const ascending = ids(items).sort();
            expect(items).toHaveLength(count);
            expect(ids(items)).toEqual(expected === 1 ? ascending : ascending.reverse());
        });

        it.each([1, -1] as const)('puts the records without a next run last (direction %d)', async (direction) => {
            const { items } = await list({ limit: 0, sort: { field: 'nextRunAt', direction } });
            const times = items.map(({ nextRunAt }) => nextRunAt?.getTime() ?? null);
            const waiting = times.slice(0, (count / RECORDS_PER_TASK) * WAITING_PER_TASK);
            expect(waiting).toEqual([...waiting].sort((x, y) => direction * (x! - y!)));
            expect(waiting).not.toContain(null);
            expect(new Set(times.slice(waiting.length))).toEqual(new Set([null]));
        });

        it.each([1, -1] as const)('sorts by _id (direction %d)', async (direction) => {
            const { items } = await list({ limit: 0, sort: { field: '_id', direction } });
            const ascending = items.map(({ _id }) => String(_id)).sort();
            expect(items.map(({ _id }) => String(_id))).toEqual(direction === 1 ? ascending : ascending.reverse());
        });

        it('sorts by _id right after the filter, where MongoDB can use the index', async () => {
            const stagesAfterFilter: object[][] = [];
            const client = mongodash.getMongoClient();
            const listener = ({ command }: any) => void stagesAfterFilter.push((command.pipeline ?? []).slice(1, 3));
            client.on('commandStarted', listener);
            await list({ limit: 5, sort: { field: '_id', direction: 1 } });
            client.off('commandStarted', listener);
            expect(stagesAfterFilter).toContainEqual([{ $sort: { _id: 1 } }, { $limit: 5 }]);
        });

        it.each(['down', 0, 2, true, {}])('refuses the sort direction %p', async (direction: any) => {
            await expect(list({ sort: { field: 'sourceDocId', direction } })).rejects.toThrow(/invalid sort direction/i);
        });

        it.each([{ skip: -1 }, { limit: 5, skip: -5 }, { skip: -0.5 }, { skip: -Infinity }])('refuses %p', async (pagination) => {
            await expect(list(pagination)).rejects.toThrow('skip must not be negative');
        });
    });

    it('returns the records as they are stored', async () => {
        const { items } = await mongodash.getReactiveTasks({ status: 'pending' }, { limit: 0 });
        for (const item of items) {
            expect(item).toEqual(await mongodash.getCollection(`${item.task}_tasks`).findOne({ _id: item._id as any }));
        }
    });
});
