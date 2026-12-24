import { describeUnknownNames } from '../src/unknownValues';

const known = ['task', 'status', 'errorMessage', '_id'];

describe('describeUnknownNames', () => {
    it.each([
        ['stauts', "stauts (did you mean 'status'?)"],
        ['STATUS', "STATUS (did you mean 'status'?)"],
        ['tag', 'tag'],
        ['owner', 'owner'],
    ])('describes %s', (name, description) => {
        expect(describeUnknownNames(['task', name], known)).toEqual([description]);
    });

    it('suggests nothing for a long list of names', () => {
        const names = Array.from({ length: 11 }, (_, index) => `status${index}`);
        expect(describeUnknownNames(names, known)).toEqual(names);
        expect(describeUnknownNames(names.slice(1), known)[0]).toBe("status1 (did you mean 'status'?)");
    });

    it('does not compare a very long name letter by letter', () => {
        const name = 'x'.repeat(5_000_000);
        const start = performance.now();
        expect(describeUnknownNames([name], known)[0]).toHaveLength(name.length);
        expect(performance.now() - start).toBeLessThan(500);
    });
});
