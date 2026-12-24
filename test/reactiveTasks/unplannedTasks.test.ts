import { createSandbox, SinonStub } from 'sinon';
import { UnplannedTasks } from '../../src/reactiveTasks/UnplannedTasks';

const LIMIT_MS = 1000;

describe('UnplannedTasks', () => {
    const sandbox = createSandbox();
    let uptime: SinonStub;
    let errors: string[];
    let unplannedTasks: UnplannedTasks;

    beforeEach(() => {
        uptime = sandbox.stub(process, 'uptime').returns(0);
        errors = [];
        unplannedTasks = new UnplannedTasks((error) => errors.push(error.message));
    });

    afterEach(() => sandbox.restore());

    function checkAfter(seconds: number, plannedTasks: string[] | undefined) {
        uptime.returns(uptime() + seconds);
        unplannedTasks.check(['a', 'b', 'c'], plannedTasks, LIMIT_MS);
    }

    it('reports each task once when it was missing for the whole time', () => {
        checkAfter(0, ['a']);
        checkAfter(0.9, ['a']);
        expect(errors).toEqual([]);

        checkAfter(0.1, ['a']);
        expect(errors).toEqual([expect.stringContaining("Nobody plans these reactive tasks: 'b', 'c'.")]);

        checkAfter(10, []);
        checkAfter(10, []);
        expect(errors.slice(1)).toEqual([expect.stringContaining("Nobody plans these reactive tasks: 'a'.")]);
    });

    it.each<[string, () => void]>([
        ['when the leader has the task again', () => checkAfter(0, ['a', 'b', 'c'])],
        ['when a leader of 2.x does not tell its tasks', () => checkAfter(0, undefined)],
        ['when this instance has led', () => unplannedTasks.reset()],
    ])('starts to count again %s', (_name, interrupt) => {
        checkAfter(0, ['a', 'b']);
        interrupt();
        checkAfter(0.9, ['a', 'b']);
        checkAfter(0.9, ['a', 'b']);
        expect(errors).toEqual([]);

        checkAfter(0.1, ['a', 'b']);
        expect(errors).toHaveLength(1);
    });
});
