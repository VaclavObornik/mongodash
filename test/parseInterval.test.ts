import { times } from 'lodash';
import { createIntervalFunction } from '../src/parseInterval';

describe('createIntervalFunction', () => {
    describe('number input', () => {
        it('should accept number as milliseconds', () => {
            const getNext = createIntervalFunction(3600000);
            const now = Date.now();
            const next = getNext();
            expect(next.getTime()).toBeGreaterThanOrEqual(now + 3600000);
            expect(next.getTime()).toBeLessThanOrEqual(Date.now() + 3600000);
        });

        it('should throw for non-finite numbers', () => {
            expect(() => createIntervalFunction(Infinity)).toThrow(/finite/);
            expect(() => createIntervalFunction(NaN)).toThrow(/finite/);
        });

        it('should throw for zero or negative numbers (would busy-loop)', () => {
            expect(() => createIntervalFunction(0)).toThrow(/positive/);
            expect(() => createIntervalFunction(-5)).toThrow(/positive/);
        });
    });

    describe('duration string input', () => {
        it('should parse hours', () => {
            const getNext = createIntervalFunction('1h');
            const now = Date.now();
            const next = getNext();
            expect(next.getTime()).toBeGreaterThanOrEqual(now + 3600000);
        });

        it('should parse days', () => {
            const getNext = createIntervalFunction('7d');
            const now = Date.now();
            const next = getNext();
            expect(next.getTime()).toBeGreaterThanOrEqual(now + 7 * 24 * 60 * 60 * 1000);
        });

        it('should parse milliseconds', () => {
            const getNext = createIntervalFunction('500ms');
            const now = Date.now();
            const next = getNext();
            expect(next.getTime()).toBeGreaterThanOrEqual(now + 500);
        });

        it('should throw for invalid duration string', () => {
            expect(() => createIntervalFunction('invalid')).toThrow(/Invalid interval/);
        });

        it('should throw for zero or negative durations (would busy-loop)', () => {
            expect(() => createIntervalFunction('0s')).toThrow(/must be positive/);
            expect(() => createIntervalFunction('-1h')).toThrow(/must be positive/);
        });
    });

    describe('cron expression input (with CRON prefix)', () => {
        it('should parse cron expression with CRON prefix and calculate interval', () => {
            // Every minute - next occurrence
            const getNext = createIntervalFunction('CRON * * * * *');
            const now = Date.now();
            const next = getNext();
            expect(next.getTime()).toBeGreaterThan(now);
            // Should be less than 60 seconds from now
            expect(next.getTime()).toBeLessThanOrEqual(Date.now() + 60 * 1000);
        });

        it('should respect referenceDate', () => {
            // 3am daily
            const getNext = createIntervalFunction('CRON 0 3 * * *', { cronOptions: { tz: 'UTC' } });
            const refDate = new Date('2023-01-01T10:00:00Z');
            const next = getNext(refDate);
            // Should be 2023-01-02T03:00:00Z
            expect(next.toISOString()).toBe('2023-01-02T03:00:00.000Z');
        });

        it('should be stateless', () => {
            const getNext = createIntervalFunction('CRON 0 3 * * *', { cronOptions: { tz: 'UTC' } });
            const refDate1 = new Date('2023-01-01T10:00:00Z');
            const next1 = getNext(refDate1);
            expect(next1.toISOString()).toBe('2023-01-02T03:00:00.000Z');

            const refDate2 = new Date('2023-01-05T10:00:00Z');
            const next2 = getNext(refDate2);
            expect(next2.toISOString()).toBe('2023-01-06T03:00:00.000Z');
        });

        describe('with H', () => {
            const getMonth = (options: Parameters<typeof createIntervalFunction>[1]) => {
                const getNext = createIntervalFunction('CRON H 3 * * *', options);
                const dates = [new Date('2027-01-01T00:00:00Z')];
                while (dates.length <= 30) dates.push(getNext(dates[dates.length - 1]));
                return dates.slice(1).map((date) => date.toISOString());
            };
            const daysAt = (minute: string) => times(30, (n) => `2027-01-${`${n + 1}`.padStart(2, '0')}T03:${minute}:00.000Z`);
            const minuteOf = ([first]: string[]) => first.slice(14, 16);

            it.each([
                ['of the seed', { hashSeed: 'invoices' }],
                ['of the expression when there is no seed', {}],
            ])('should keep one time %s', (_name, { hashSeed }: { hashSeed?: string }) => {
                const month = getMonth({ cronOptions: { tz: 'UTC', hashSeed: undefined }, hashSeed });
                expect(month).toEqual(daysAt(minuteOf(month)));
            });

            it('should give two seeds two times', () => {
                const [first, second] = ['invoices', 'reports'].map((hashSeed) => minuteOf(getMonth({ hashSeed })));
                expect(first).not.toBe(second);
            });

            it('should prefer the seed of the app', () => {
                const [first, second] = ['invoices', 'reports'].map((hashSeed) => getMonth({ cronOptions: { hashSeed: 'app' }, hashSeed }));
                expect(first).toEqual(second);
            });
        });

        it('should be case insensitive for CRON prefix', () => {
            const getNext1 = createIntervalFunction('CRON * * * * *');
            const getNext2 = createIntervalFunction('cron * * * * *');
            const now = Date.now();
            expect(getNext1().getTime()).toBeGreaterThan(now);
            expect(getNext2().getTime()).toBeGreaterThan(now);
        });

        it('should throw for invalid cron expression', () => {
            expect(() => createIntervalFunction('CRON invalid')).toThrow(/Invalid interval/);
        });

        it('should NOT treat string with spaces as cron without CRON prefix', () => {
            // Without CRON prefix, spaces in string should be treated as duration (and fail)
            expect(() => createIntervalFunction('0 3 * * *')).toThrow(/Invalid interval/);
        });
    });
});
