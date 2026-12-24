import { Document } from 'mongodb';
import * as sinon from 'sinon';
import { getNewInstance } from '../testHelpers';

jest.setTimeout(60_000);

describe('Reactive tasks - a crash while a new trigger config is stored', () => {
    const instances: ReturnType<typeof getNewInstance>[] = [];

    afterEach(async () => {
        sinon.restore();
        for (const instance of instances.splice(0)) {
            await instance.cleanUpInstance();
        }
    });

    const isEvolutionWrite = ({ $set = {}, $unset = {} }: Document) =>
        Object.keys($set).some((path) => path.startsWith('tasks.')) || Object.keys($unset).some((path) => path.startsWith('reconciliation.'));

    /** Resolves when the planner of the new instance has started (or failed to) and returns the planned documents. */
    async function deploy(filter: Document, { crashAtWrite, cleanDatabase = false }: { crashAtWrite?: number; cleanDatabase?: boolean } = {}) {
        const instance = getNewInstance();
        instances.push(instance);
        const { mongodash } = instance;
        const errors: string[] = [];
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} }, { keepDatabase: !cleanDatabase });
        await mongodash.reactiveTask({ task: 'evolving', collection: 'evolving', filter, handler: async () => {} });

        if (cleanDatabase) {
            await mongodash.getCollection<{ _id: string }>('evolving').insertMany([
                { _id: 'a', status: 'A' },
                { _id: 'b', status: 'B' },
            ] as Document[] as any);
        }
        if (crashAtWrite) {
            const globals = mongodash.getCollection('_mongodash_globals');
            const updateOne = globals.updateOne.bind(globals);
            let evolutionWrites = 0;
            sinon.stub(globals, 'updateOne').callsFake((async (selector: any, update: any, options: any) => {
                if (isEvolutionWrite(update) && ++evolutionWrites >= crashAtWrite) throw new Error('Simulated crash');
                return updateOne(selector, update, options);
            }) as any);
        }

        await mongodash.startReactiveTasks();
        const planned = await mongodash.getCollection('evolving_tasks').distinct('sourceDocId');
        await instance.cleanUpInstance();
        return { planned, errors };
    }

    it.each([1, 2])('still scans the collection on the next start (crash at write %i)', async (crashAtWrite) => {
        expect(await deploy({ status: 'A' }, { cleanDatabase: true })).toEqual({ planned: ['a'], errors: [] });

        const newFilter = { status: { $in: ['A', 'B'] } };
        expect((await deploy(newFilter, { crashAtWrite })).errors).toContain('Simulated crash');

        expect(await deploy(newFilter)).toEqual({ planned: ['a', 'b'], errors: [] });
    });
});
