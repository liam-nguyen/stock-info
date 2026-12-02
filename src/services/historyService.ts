import { config } from "../config";
import { asArray, asNumber, asRecord, CacheRecordShape, parseCachedRecord, toTimestampMs } from "../lib/cacheBase";
import { computeNextRefreshAt } from "../lib/marketSession";
import { getRedisClient } from "../lib/redis";
import { resolveFetchSymbol } from "../lib/symbolProxy";
import { ChartInterval, YahooFinanceService } from "./YahooFinanceService";

export type HistoryCacheSourceStatus = "fresh" | "cached" | "stale_on_error" | "error";

const yahooFinanceService = new YahooFinanceService();

export type HistoryRange = "1mo" | "3mo" | "6mo" | "1y" | "2y" | "5y" | "max";
export type HistoryInterval = ChartInterval;

export const HISTORY_RANGES: readonly HistoryRange[] = ["1mo", "3mo", "6mo", "1y", "2y", "5y", "max"];
export const HISTORY_INTERVALS: readonly HistoryInterval[] = ["1d", "1wk", "1mo"];

export const isHistoryRange = (value: string): value is HistoryRange =>
    (HISTORY_RANGES as readonly string[]).includes(value);

export const isHistoryInterval = (value: string): value is HistoryInterval =>
    (HISTORY_INTERVALS as readonly string[]).includes(value);

/** Look-back window per range (days) — mapped to the chart module's `period1`. */
const RANGE_LOOKBACK_DAYS: Record<HistoryRange, number> = {
    "1mo": 30,
    "3mo": 90,
    "6mo": 180,
    "1y": 365,
    "2y": 730,
    "5y": 1825,
    max: 36500,
};

export interface HistoryBar {
    /** Bar start, ISO string (daily bars are session open, e.g. "2025-09-29T13:30:00.000Z"). */
    date: string;
    open: number | null;
    high: number | null;
    low: number | null;
    close: number | null;
    volume: number | null;
}

export interface HistoryCacheRecord extends CacheRecordShape {
    symbol: string;
    fetchedAt: number;
    nextRefreshAt: number;
    source: "yahoo-finance2";
    data: HistoryBar[];
}

export interface HistoryResult {
    symbol: string;
    status: HistoryCacheSourceStatus;
    fetchedAt?: number;
    nextRefreshAt?: number;
    error?: string;
    proxyBy?: string;
    /** OHLCV bars, oldest → newest (omitted on fetch errors, same as /stocks). */
    history?: HistoryBar[];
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

/** Scale $/share price fields for proxied tickers (volume is left alone, same as /stocks). */
const scaleByRatio = (value: unknown, ratio: number): number | null => {
    const n = asNumber(value);
    return n === null ? null : n * ratio;
};

const toBar = (quote: Record<string, unknown>, ratio: number): HistoryBar | null => {
    const dateMs = toTimestampMs(quote.date);
    if (dateMs === null) {
        return null;
    }
    return {
        date: new Date(dateMs).toISOString(),
        open: scaleByRatio(quote.open, ratio),
        high: scaleByRatio(quote.high, ratio),
        low: scaleByRatio(quote.low, ratio),
        close: scaleByRatio(quote.close, ratio),
        volume: asNumber(quote.volume),
    };
};

/** Zip the chart module's parallel arrays into OHLCV bars. */
export const mapChartToBars = (chart: unknown, ratio: number): HistoryBar[] =>
    asArray(asRecord(chart)?.quotes)
        .map((quote): HistoryBar | null => {
            const row = asRecord(quote);
            return row === undefined ? null : toBar(row, ratio);
        })
        .filter((bar): bar is HistoryBar => bar !== null);

const getHistoryKey = (symbol: string, range: HistoryRange, interval: HistoryInterval): string =>
    `stock-api:history:${symbol}:${range}:${interval}`;

const toCacheRecord = (symbol: string, data: HistoryBar[]): HistoryCacheRecord => {
    const fetchedAt = Date.now();
    return {
        symbol,
        fetchedAt,
        nextRefreshAt: computeNextRefreshAt(fetchedAt),
        source: "yahoo-finance2",
        data,
    };
};

const saveRecord = async (key: string, record: HistoryCacheRecord): Promise<void> => {
    const redis = getRedisClient();
    await redis.set(key, JSON.stringify(record), { EX: config.cacheTtlSeconds });
};

const fetchFromYahoo = async (
    requestedSymbol: string,
    range: HistoryRange,
    interval: HistoryInterval,
): Promise<HistoryBar[]> => {
    const { fetchSymbol, ratio } = resolveFetchSymbol(requestedSymbol);
    const period1 = new Date(Date.now() - RANGE_LOOKBACK_DAYS[range] * 24 * 60 * 60 * 1000);
    const raw = await yahooFinanceService.chart(fetchSymbol, { period1, interval });
    return mapChartToBars(raw, ratio);
};

const resolveHistoryFromCache = async (
    symbol: string,
    range: HistoryRange,
    interval: HistoryInterval,
    cachedRecord: HistoryCacheRecord | null,
): Promise<HistoryResult> => {
    const key = getHistoryKey(symbol, range, interval);
    const now = Date.now();
    const { fetchSymbol, ratio } = resolveFetchSymbol(symbol);
    const proxyBy = ratio !== 1 ? fetchSymbol.toUpperCase() : undefined;

    if (!cachedRecord) {
        try {
            const data = await fetchFromYahoo(symbol, range, interval);
            const freshRecord = toCacheRecord(symbol, data);
            await saveRecord(key, freshRecord);
            return {
                symbol,
                status: "fresh",
                fetchedAt: freshRecord.fetchedAt,
                nextRefreshAt: freshRecord.nextRefreshAt,
                history: freshRecord.data,
                ...(proxyBy !== undefined ? { proxyBy } : {}),
            };
        } catch (error) {
            logYahooValidationFailure(symbol, error);
            return {
                symbol,
                status: "error",
                error: error instanceof Error ? error.message : "Failed to fetch price history.",
            };
        }
    }

    if (now < cachedRecord.nextRefreshAt) {
        return {
            symbol,
            status: "cached",
            fetchedAt: cachedRecord.fetchedAt,
            nextRefreshAt: cachedRecord.nextRefreshAt,
            history: cachedRecord.data,
            ...(proxyBy !== undefined ? { proxyBy } : {}),
        };
    }

    try {
        const data = await fetchFromYahoo(symbol, range, interval);
        const freshRecord = toCacheRecord(symbol, data);
        await saveRecord(key, freshRecord);
        return {
            symbol,
            status: "fresh",
            fetchedAt: freshRecord.fetchedAt,
            nextRefreshAt: freshRecord.nextRefreshAt,
            history: freshRecord.data,
            ...(proxyBy !== undefined ? { proxyBy } : {}),
        };
    } catch (error) {
        logYahooValidationFailure(symbol, error);
        return {
            symbol,
            status: "stale_on_error",
            fetchedAt: cachedRecord.fetchedAt,
            nextRefreshAt: cachedRecord.nextRefreshAt,
            history: cachedRecord.data,
            error: error instanceof Error ? error.message : "Refresh failed, using stale cache.",
            ...(proxyBy !== undefined ? { proxyBy } : {}),
        };
    }
};

export const getHistory = async (
    symbolInput: string,
    range: HistoryRange,
    interval: HistoryInterval,
): Promise<HistoryResult> => {
    const symbol = symbolInput.trim().toUpperCase();
    const redis = getRedisClient();
    let cachedRecord: HistoryCacheRecord | null = null;
    try {
        cachedRecord = parseCachedRecord<HistoryCacheRecord>(await redis.get(getHistoryKey(symbol, range, interval)));
    } catch {
        // Redis unavailable — will fetch fresh from Yahoo
    }
    return resolveHistoryFromCache(symbol, range, interval, cachedRecord);
};
