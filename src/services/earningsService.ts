import { config } from "../config";
import { asArray, asNumber, asRecord, CacheRecordShape, parseCachedRecord, toTimestampMs } from "../lib/cacheBase";
import { computeNextRefreshAt } from "../lib/marketSession";
import { getRedisClient } from "../lib/redis";
import { resolveFetchSymbol } from "../lib/symbolProxy";
import { QuoteSummaryModuleNames, YahooFinanceService } from "./YahooFinanceService";

export type EarningsCacheSourceStatus = "fresh" | "cached" | "stale_on_error" | "error";

const yahooFinanceService = new YahooFinanceService();

const EARNINGS_MODULES: QuoteSummaryModuleNames = ["calendarEvents", "earnings", "earningsHistory", "earningsTrend"];

/** A report earlier today is still "upcoming" for calendar purposes; older dates are dropped. */
const PAST_DATE_GRACE_MS = 24 * 60 * 60 * 1000;
/** Quarterly report cadence (≈13 weeks) used to derive an estimated next report date. */
const QUARTER_MS = 91 * 24 * 60 * 60 * 1000;
/** Typical lag between fiscal quarter end and the report date (used when no report date is known). */
const REPORT_LAG_MS = 28 * 24 * 60 * 60 * 1000;

export interface EarningsHistoryEntry {
    /** Quarter label derived from the fiscal quarter end, e.g. "Q2 2026". */
    quarter: string;
    epsActual: number | null;
    epsEstimate: number | null;
    /** Yahoo convention: a fraction (0.08 = +8%). */
    surprisePercent: number | null;
}

export interface EarningsTrendEntry {
    /** Yahoo period key: "0q", "+1q", "0y", "+1y". */
    period: string;
    /** Yahoo convention: a fraction (0.045 = +4.5%). */
    growth: number | null;
    /** Consensus EPS estimate (yahoo-finance2 `earningsEstimate.avg`). */
    avg: number | null;
}

export interface EarningsData {
    /** Upcoming report date(s), ISO strings (e.g. "2026-10-28T20:00:00.000Z"). */
    earningsDate: string[];
    isEarningsDateEstimate: boolean;
    /** Last up to 4 reported quarters, oldest first. */
    earningsHistory: EarningsHistoryEntry[];
    /** Forward consensus periods (current + next quarter, current + next year). */
    earningsTrend: EarningsTrendEntry[];
}

export interface EarningsCacheRecord extends CacheRecordShape {
    symbol: string;
    fetchedAt: number;
    nextRefreshAt: number;
    source: "yahoo-finance2";
    data: EarningsData;
}

export interface EarningsResult {
    symbol: string;
    status: EarningsCacheSourceStatus;
    fetchedAt?: number;
    nextRefreshAt?: number;
    error?: string;
    proxyBy?: string;
    /** Earnings payload fields are omitted on fetch errors (same as /stocks). */
    earningsDate?: string[];
    isEarningsDateEstimate?: boolean;
    earningsHistory?: EarningsHistoryEntry[];
    earningsTrend?: EarningsTrendEntry[];
}

function logYahooValidationFailure(symbol: string, error: unknown): void {
    if (error === null || typeof error !== "object") {
        return;
    }
    const msg = error instanceof Error ? error.message : "";
    if (msg !== "Failed Yahoo Schema validation") {
        return;
    }
    const withExtras = error as Error & { errors?: unknown };
    console.error(`[stock-api] Yahoo schema validation failed for ${symbol}`, withExtras.errors ?? error);
}

/** Scale $/share values for proxied tickers (fractional-claim model, same as /stocks prices). */
const scaleByRatio = (value: number | null, ratio: number): number | null =>
    value === null || ratio === 1 ? value : value * ratio;

type DatePick = { dates: string[]; estimateFlag: boolean | null };

/** Upcoming dates from a record holding `earningsDate` + `isEarningsDateEstimate` (Yahoo date coercion is lossy — accept anything). */
const pickDates = (record: Record<string, unknown> | undefined, nowMs: number): DatePick => {
    if (record === undefined) {
        return { dates: [], estimateFlag: null };
    }
    const dates = asArray(record.earningsDate)
        .map(toTimestampMs)
        .filter((ms): ms is number => ms !== null && ms >= nowMs - PAST_DATE_GRACE_MS)
        .map((ms) => new Date(ms).toISOString());
    return {
        dates,
        estimateFlag: typeof record.isEarningsDateEstimate === "boolean" ? record.isEarningsDateEstimate : null,
    };
};

/** Secondary source: the `earnings` module keeps its calendar at `earningsChart` (top level too in some payloads). */
const extractEarningsModuleDates = (earningsModule: Record<string, unknown> | undefined, nowMs: number): DatePick => {
    const topLevel = pickDates(earningsModule, nowMs);
    const fromChart = pickDates(asRecord(earningsModule?.earningsChart), nowMs);
    return {
        dates: topLevel.dates.length > 0 ? topLevel.dates : fromChart.dates,
        estimateFlag: topLevel.estimateFlag ?? fromChart.estimateFlag,
    };
};

/**
 * Fallback when Yahoo has no calendar date at all: anchor on the last known report
 * date (or last quarter end + typical reporting lag), then step forward in
 * quarterly cadence until the date is in the future. Consumers must treat these
 * as estimates (`isEarningsDateEstimate: true`).
 */
const deriveUpcomingDates = (
    earningsModule: Record<string, unknown> | undefined,
    historyModule: Record<string, unknown> | undefined,
    nowMs: number,
): string[] => {
    let anchorMs: number | null = null;
    for (const entry of asArray(asRecord(earningsModule?.earningsChart)?.quarterly)) {
        const reported = toTimestampMs(asRecord(entry)?.reportedDate);
        if (reported !== null && (anchorMs === null || reported > anchorMs)) {
            anchorMs = reported;
        }
    }
    if (anchorMs === null) {
        let lastQuarterEndMs: number | null = null;
        for (const entry of asArray(historyModule?.history)) {
            const quarterEnd = toTimestampMs(asRecord(entry)?.quarter);
            if (quarterEnd !== null && (lastQuarterEndMs === null || quarterEnd > lastQuarterEndMs)) {
                lastQuarterEndMs = quarterEnd;
            }
        }
        anchorMs = lastQuarterEndMs === null ? null : lastQuarterEndMs + REPORT_LAG_MS;
    }
    if (anchorMs === null) {
        return [];
    }
    let nextMs = anchorMs + QUARTER_MS;
    while (nextMs < nowMs) {
        nextMs += QUARTER_MS;
    }
    return [new Date(nextMs).toISOString()];
};

const quarterLabel = (quarterMs: number): string => {
    const d = new Date(quarterMs);
    return `Q${Math.floor(d.getUTCMonth() / 3) + 1} ${d.getUTCFullYear()}`;
};

const mapEarningsHistory = (historyModule: Record<string, unknown> | undefined, ratio: number): EarningsHistoryEntry[] =>
    asArray(historyModule?.history)
        .map((entry): EarningsHistoryEntry | null => {
            const row = asRecord(entry);
            const quarterMs = row === undefined ? null : toTimestampMs(row.quarter);
            if (row === undefined || quarterMs === null) {
                return null;
            }
            return {
                quarter: quarterLabel(quarterMs),
                epsActual: scaleByRatio(asNumber(row.epsActual), ratio),
                epsEstimate: scaleByRatio(asNumber(row.epsEstimate), ratio),
                surprisePercent: asNumber(row.surprisePercent),
            };
        })
        .filter((entry): entry is EarningsHistoryEntry => entry !== null)
        .slice(-4);

const mapEarningsTrend = (trendModule: Record<string, unknown> | undefined, ratio: number): EarningsTrendEntry[] =>
    asArray(trendModule?.trend)
        .map((entry): EarningsTrendEntry | null => {
            const row = asRecord(entry);
            if (row === undefined || typeof row.period !== "string") {
                return null;
            }
            return {
                period: row.period,
                growth: asNumber(row.growth),
                avg: scaleByRatio(asNumber(asRecord(row.earningsEstimate)?.avg), ratio),
            };
        })
        .filter((entry): entry is EarningsTrendEntry => entry !== null);

export const buildEarningsData = (
    quoteSummary: unknown,
    nowMs: number,
    ratio: number,
): EarningsData => {
    const modules = asRecord(quoteSummary);
    const calendarPick = pickDates(asRecord(asRecord(modules?.calendarEvents)?.earnings), nowMs);
    const earningsModule = asRecord(modules?.earnings);
    const earningsPick = extractEarningsModuleDates(earningsModule, nowMs);
    const upcoming = calendarPick.dates.length > 0 ? calendarPick : earningsPick;

    let earningsDate = upcoming.dates;
    let isEarningsDateEstimate = upcoming.estimateFlag ?? false;
    if (earningsDate.length === 0) {
        earningsDate = deriveUpcomingDates(earningsModule, asRecord(modules?.earningsHistory), nowMs);
        if (earningsDate.length > 0) {
            isEarningsDateEstimate = true;
        }
    }

    return {
        earningsDate,
        isEarningsDateEstimate,
        earningsHistory: mapEarningsHistory(asRecord(modules?.earningsHistory), ratio),
        earningsTrend: mapEarningsTrend(asRecord(modules?.earningsTrend), ratio),
    };
};

const getEarningsKey = (symbol: string): string => `stock-api:earnings:${symbol}`;

const toCacheRecord = (symbol: string, data: EarningsData): EarningsCacheRecord => {
    const fetchedAt = Date.now();
    return {
        symbol,
        fetchedAt,
        nextRefreshAt: computeNextRefreshAt(fetchedAt),
        source: "yahoo-finance2",
        data,
    };
};

const saveRecord = async (key: string, record: EarningsCacheRecord): Promise<void> => {
    const redis = getRedisClient();
    await redis.set(key, JSON.stringify(record), { EX: config.cacheTtlSeconds });
};

const fetchFromYahoo = async (requestedSymbol: string): Promise<EarningsData> => {
    const { fetchSymbol, ratio } = resolveFetchSymbol(requestedSymbol);
    const raw = await yahooFinanceService.quoteSummary(fetchSymbol, EARNINGS_MODULES);
    return buildEarningsData(raw, Date.now(), ratio);
};

const resolveEarningsFromCache = async (
    symbol: string,
    cachedRecord: EarningsCacheRecord | null,
): Promise<EarningsResult> => {
    const key = getEarningsKey(symbol);
    const now = Date.now();
    const { fetchSymbol, ratio } = resolveFetchSymbol(symbol);
    const proxyBy = ratio !== 1 ? fetchSymbol.toUpperCase() : undefined;

    if (!cachedRecord) {
        try {
            const data = await fetchFromYahoo(symbol);
            const freshRecord = toCacheRecord(symbol, data);
            await saveRecord(key, freshRecord);
            return {
                symbol,
                status: "fresh",
                fetchedAt: freshRecord.fetchedAt,
                nextRefreshAt: freshRecord.nextRefreshAt,
                ...freshRecord.data,
                ...(proxyBy !== undefined ? { proxyBy } : {}),
            };
        } catch (error) {
            logYahooValidationFailure(symbol, error);
            return {
                symbol,
                status: "error",
                error: error instanceof Error ? error.message : "Failed to fetch earnings data.",
            };
        }
    }

    if (now < cachedRecord.nextRefreshAt) {
        return {
            symbol,
            status: "cached",
            fetchedAt: cachedRecord.fetchedAt,
            nextRefreshAt: cachedRecord.nextRefreshAt,
            ...cachedRecord.data,
            ...(proxyBy !== undefined ? { proxyBy } : {}),
        };
    }

    try {
        const data = await fetchFromYahoo(symbol);
        const freshRecord = toCacheRecord(symbol, data);
        await saveRecord(key, freshRecord);
        return {
            symbol,
            status: "fresh",
            fetchedAt: freshRecord.fetchedAt,
            nextRefreshAt: freshRecord.nextRefreshAt,
            ...freshRecord.data,
            ...(proxyBy !== undefined ? { proxyBy } : {}),
        };
    } catch (error) {
        logYahooValidationFailure(symbol, error);
        return {
            symbol,
            status: "stale_on_error",
            fetchedAt: cachedRecord.fetchedAt,
            nextRefreshAt: cachedRecord.nextRefreshAt,
            ...cachedRecord.data,
            error: error instanceof Error ? error.message : "Refresh failed, using stale cache.",
            ...(proxyBy !== undefined ? { proxyBy } : {}),
        };
    }
};

export const getEarnings = async (symbolInput: string): Promise<EarningsResult> => {
    const symbol = symbolInput.trim().toUpperCase();
    const redis = getRedisClient();
    let cachedRecord: EarningsCacheRecord | null = null;
    try {
        cachedRecord = parseCachedRecord<EarningsCacheRecord>(await redis.get(getEarningsKey(symbol)));
    } catch {
        // Redis unavailable — will fetch fresh from Yahoo
    }
    return resolveEarningsFromCache(symbol, cachedRecord);
};
