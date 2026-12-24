import { times } from 'lodash';
import { createIntervalFunction, parseDuration } from '../src/parseInterval';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe('parseDuration', () => {
    it.each([
        ['500ms', 500],
        ['5e-1ms', 0.5],
        [' 5 m ', 5 * MINUTE],
        ['1.5h', 1.5 * HOUR],
        ['.5 hours', HOUR / 2],
        ['1h30m', 1.5 * HOUR],
        ['1h, 30m', 1.5 * HOUR],
        ['1 Hour and 30 MINUTES', 1.5 * HOUR],
        ['an hour', HOUR],
        ['+5m', 5 * MINUTE],
        ['-1h 30m', -1.5 * HOUR],
        ['2 weeks 3 Days', 17 * 24 * HOUR],
        ['3mo', 3 * 730 * HOUR],
        ['3Mo', 3 * 730 * HOUR],
        ['0s', 0],
    ])('reads %j', (text, ms) => {
        expect(parseDuration(text)).toBe(ms);
    });

    it.each(['1M', '30M', ' 5 M ', '1h 30M', 'a M'])('refuses %j, which can mean minutes or months', (text) => {
        expect(() => parseDuration(text)).toThrow(`'${text}' can mean minutes or months. Write 'm' for minutes or 'mo' for months.`);
    });

    it.each([
        ...['1,5h', '1,000ms', '1 000ms', '1.5.2h', '1h30', '5000', '', 'h', 'soon'],
        ...['1h 10 sek', '3 foo 1h', '1hx', 'half an hour', 'every 5 minutes', '1h-30m', '--1h'],
        ...['PT5M', 'PT1H', 'P1M', 'P3D'],
    ])('refuses %j', (text) => {
        expect(() => parseDuration(text)).toThrow(
            `'${text}' is not a duration. Use numbers with units, for example '500ms', '1.5h', '1h 30m' or '3mo' (months).`,
        );
    });
});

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

        it.each([Number.MAX_SAFE_INTEGER, '300000 years'])('refuses %j, which is too far for a date', (interval) => {
            expect(() => createIntervalFunction(interval)).toThrow('is too far for a date.');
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
            expect(() => createIntervalFunction('1M')).toThrow("Invalid interval. '1M' can mean minutes or months.");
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

        it.each(['CRON @daily', 'CRON  0  3 * * *', 'CRON 0 0 3 * * *'])('should accept %j', (interval) => {
            expect(() => createIntervalFunction(interval)).not.toThrow();
        });

        it('should be case insensitive for CRON prefix', () => {
            const getNext1 = createIntervalFunction('CRON * * * * *');
            const getNext2 = createIntervalFunction('cron * * * * *');
            const now = Date.now();
            expect(getNext1().getTime()).toBeGreaterThan(now);
            expect(getNext2().getTime()).toBeGreaterThan(now);
        });
    });

    describe('wrong intervals', () => {
        const KINDS = `It must be a number of milliseconds, a duration such as '5m' or a cron expression such as 'CRON 0 3 * * *'`;

        it.each<[unknown, string]>([
            [0, 'It must be a positive, finite number of milliseconds, got 0.'],
            [NaN, 'It must be a positive, finite number of milliseconds, got NaN.'],
            [Infinity, 'It must be a positive, finite number of milliseconds, got Infinity.'],
            [1e18, '1000000000000000000 milliseconds from now is too far for a date.'],
            [null, `${KINDS}, got null.`],
            [{}, `${KINDS}, got {}.`],
            ['-1h', "Duration '-1h' must be positive."],
            ['CRON 61 * * * *', "'CRON 61 * * * *': Constraint error, got value 61 expected range 0-59."],
            ['CRON ', "'CRON ': a cron expression needs 5 or 6 fields, for example '0 3 * * *'."],
            ['CRON 0 3 * *', "'CRON 0 3 * *': a cron expression needs 5 or 6 fields, for example '0 3 * * *'."],
            [' 0 3 * * *', "Cron expressions must start with 'CRON ': write 'CRON 0 3 * * *'."],
        ])('explains what is wrong with %p', (interval, reason) => {
            expect(() => createIntervalFunction(interval as string)).toThrow(new Error(`Invalid interval. ${reason}`));
        });
    });
});
