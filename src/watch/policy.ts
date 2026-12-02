/**
 * When each kind of data is worth fetching again, as pure functions of the clock (the scheduler just asks "when next?").
 *
 *  - Quotes and valuation (price, P/E, PEG...): every 15 minutes while the US market is open, once more just after the close
 *    (16:10 ET) and then nothing until the next session. US exchange holidays are not modelled (a holiday costs a few useless fetches).
 *  - Company facts (Yahoo fundamentals and analysts, SEC filed numbers): once a weekday morning (06:30 ET).
 *  - SEC filings: every 6 hours normally, but every 30 minutes (SEC takes filings 06:00 to 22:00 ET on weekdays) while a report is likely:
 *      near earnings (from a day before to a week after the date Yahoo gives), or in the usual window for the next quarterly report
 *      (20 to 60 days after the quarter that follows the last report we hold).
 */
const MIN = 60_000;
const DAY = 86_400_000;
const ZONE = "America/New_York";

const fmt = new Intl.DateTimeFormat("en-US", { timeZone: ZONE, weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23" });
const DAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function eastern(ms: number): { weekday: number; minutes: number } {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
    return { weekday: DAYS[parts.weekday], minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

const isWeekday = (d: number): boolean => d >= 1 && d <= 5;

export function marketOpen(ms: number): boolean {
    const { weekday, minutes } = eastern(ms);
    return isWeekday(weekday) && minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

/** The first moment after `from` (stepping by `step`) for which `ok` holds; gives up after four days. */
function scan(from: number, step: number, ok: (ms: number) => boolean): number {
    for (let t = from + step; t < from + 4 * DAY; t += step) {
        if (ok(t)) {
            return t;
        }
    }
    return from + DAY;
}

export function nextQuoteAt(now: number): number {
    if (marketOpen(now)) {
        return now + 15 * MIN;
    }
    return scan(now, 5 * MIN, (t) => {
        const { weekday, minutes } = eastern(t);
        return marketOpen(t) || (isWeekday(weekday) && minutes >= 16 * 60 + 10 && minutes < 16 * 60 + 15);
    });
}

export function nextFactsAt(now: number): number {
    return scan(now, 30 * MIN, (t) => {
        const { weekday, minutes } = eastern(t);
        return isWeekday(weekday) && minutes >= 6 * 60 + 30 && minutes < 7 * 60;
    });
}

const filingHours = (ms: number): boolean => {
    const { weekday, minutes } = eastern(ms);
    return isWeekday(weekday) && minutes >= 6 * 60 && minutes < 22 * 60;
};

export interface FilingsInput {
    /** The next earnings date Yahoo reports (epoch ms), if known. */
    earningsAt?: number | null;
    /** The period end of the newest report we hold (ISO date), if any. */
    lastPeriodEnd?: string | null;
}

export interface FilingsPlan {
    hot: boolean;
    nextAt: number;
    reason: string;
}

const day = (ms: number): string => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: ZONE });

export function filingsPlan(now: number, input: FilingsInput): FilingsPlan {
    let reason = "";
    const e = input.earningsAt;
    if (e && now >= e - DAY && now <= e + 7 * DAY) {
        reason = `earnings ${now < e ? "expected" : "were"} ${day(e)}`;
    } else if (input.lastPeriodEnd) {
        const last = Date.parse(input.lastPeriodEnd);
        if (Number.isFinite(last)) {
            const next = new Date(last);
            next.setUTCMonth(next.getUTCMonth() + 3);
            if (now >= next.getTime() + 20 * DAY && now <= next.getTime() + 60 * DAY) {
                reason = "the next quarterly report is due about now";
            }
        }
    }
    if (reason) {
        const nextAt = filingHours(now + 30 * MIN) ? now + 30 * MIN : scan(now, 30 * MIN, (t) => filingHours(t));
        return { hot: true, nextAt, reason: `Every 30 minutes (${reason})` };
    }
    return { hot: false, nextAt: now + 6 * 60 * MIN, reason: "Every 6 hours" };
}
