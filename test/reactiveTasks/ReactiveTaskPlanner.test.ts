import { ReactiveTaskPlanner } from '../../src/reactiveTasks/ReactiveTaskPlanner';

import { noop } from 'lodash';
import { Document } from 'mongodb';

describe('ReactiveTaskPlanner', () => {
    describe('getChangeStreamPipeline', () => {
        it('should project only necessary fields to reduce memory usage', () => {
            const mockRegistry: any = {
                getAllTasks: () => [
                    {
                        sourceCollection: { collectionName: 'testColl' },
                        filter: {},
                        tasksCollection: { collectionName: 'testColl_tasks' },
                        task: 'testTask',
                    },
                ],
                getEntry: () => undefined,
            };

            const planner = new ReactiveTaskPlanner(
                { findOne: jest.fn() } as any, // Mock GlobalsCollection
                'instance-id',
                mockRegistry,
                { onStreamError: noop, onTaskPlanned: noop },
                { batchSize: 100, batchIntervalMs: 1000, getNextCleanupDate: () => new Date() } as any,
            );

            // Access private method
            const pipeline = (planner as any).getChangeStreamPipeline();

            // Verify the last stage is a $project
            const lastStage = pipeline[pipeline.length - 1];
            expect(lastStage).toBeDefined();
            expect(lastStage.$project).toBeDefined();

            // Verify projected fields
            expect(lastStage.$project).toEqual({
                _id: 1,
                operationType: 1,
                ns: 1,
                to: 1,
                documentKey: 1,
                clusterTime: 1,
            });

            // Explicitly ensure 'fullDocument' and 'updateDescription' are NOT present (by absence of inclusion or explicit exclusion if we used exclusion style)
            // Since we use inclusion style, they are excluded by default.
            expect(Object.keys(lastStage.$project)).not.toContain('fullDocument');
            expect(Object.keys(lastStage.$project)).not.toContain('updateDescription');
        });

        const PAID = { 'fullDocument.status': 'paid' };
        const DELETE = { operationType: 'delete' };
        const NO_DELETE = { operationType: { $ne: 'delete' } };

        function getConditions(...tasks: [collectionName: string, filter?: Document, deleteWhen?: string][]): Document[] {
            const getAllTasks = () =>
                tasks.map(([collectionName, filter, deleteWhen]) => ({
                    sourceCollection: { collectionName },
                    filter,
                    cleanupPolicyParsed: deleteWhen && { deleteWhen, keepForMs: 0 },
                }));
            const planner = new ReactiveTaskPlanner({} as any, 'instance-id', { getAllTasks } as any, { onStreamError: noop, onTaskPlanned: noop }, {} as any);
            return (planner as any).getChangeStreamPipeline()[0].$match.$or.slice(0, -1);
        }

        it('has one condition for all the collections where every change counts', () => {
            const expression = { $expr: { $gt: ['$a', '$b'] } };
            expect(getConditions(['a'], ['b', {}], ['c', expression], ['d', { status: 'paid' }], ['d'], ['d', { status: 'new' }])).toEqual([
                { 'ns.coll': { $in: ['a', 'b', 'c', 'd'] } },
            ]);
        });

        it('has a condition for each collection where only some changes count', () => {
            expect(getConditions(['a', { status: 'paid' }], ['a', { total: { $gt: 5 } }], ['b'], ['c', { status: 'paid' }])).toEqual([
                { 'ns.coll': 'a', $or: [PAID, { 'fullDocument.total': { $gt: 5 } }, DELETE] },
                { 'ns.coll': 'c', $or: [PAID, DELETE] },
                { 'ns.coll': { $in: ['b'] } },
            ]);
        });

        it('reads the deletes only where the cleanup policy of some task needs them', () => {
            expect(
                getConditions(
                    ['a', { status: 'paid' }, 'never'],
                    ['b', { status: 'paid' }, 'never'],
                    ['b', { status: 'paid' }, 'sourceDocumentDeleted'],
                    ['c', {}, 'never'],
                    ['d', {}, 'never'],
                    ['e', {}, 'sourceDocumentDeletedOrNoLongerMatching'],
                ),
            ).toEqual([
                { 'ns.coll': 'a', ...NO_DELETE, $or: [PAID] },
                { 'ns.coll': 'b', $or: [PAID, PAID, DELETE] },
                { 'ns.coll': { $in: ['e'] } },
                { 'ns.coll': { $in: ['c', 'd'] }, ...NO_DELETE },
            ]);
        });
    });
});
