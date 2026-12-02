import { config } from "../config";
import { computeNextRefreshAt } from "../lib/marketSession";
import { getRedisClient } from "../lib/redis";
import { fetchFundNavQuote, hasFundNavSource } from "../lib/fundNav";
import { applyPriceProxyToYahooData, resolveFetchSymbol } from "../lib/symbolProxy";
import { CacheRecordShape, finalizePayload, parseCachedRecord } from "../lib/cacheBase";
import { YahooFinanceService } from "./YahooFinanceService";

export type CacheSourceStatus = "fresh" | "cached" | "stale_on_error" | "error";
const yahooFinanceService = new YahooFinanceService();

export interface StockCacheRecord extends CacheRecordShape {
    symbol: string;
    fetchedAt: number;
    nextRefreshAt: number;
    source: "yahoo-finance2";
    data: unknown;
}

export interface StockResult {
    symbol: string;
    status: CacheSourceStatus;
    fetchedAt?: number;
    nextRefreshAt?: number;
    data?: unknown;
    error?: string;
}

/** Log schema validation details from yahoo-finance2 when a fetch still fails. */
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

const getStockKey = (symbol: string): string => `stock-api:stock:${symbol}`;

const buildNextRefreshAt = (fromMs: number): number => computeNextRefreshAt(fromMs);

const toCacheRecord = (symbol: string, data: unknown): StockCacheRecord => {
    const fetchedAt = Date.now();
    return {
        symbol,
        fetchedAt,
        nextRefreshAt: buildNextRefreshAt(fetchedAt),
        source: "yahoo-finance2",
        data,
    };
};

/**
 * Cache writes are best-effort: the service is designed to run without Redis
 * (see `ensureRedisConnected`), so a failed write must not discard data that was
 * fetched successfully.
 */
const saveRecord = async (key: string, record: StockCacheRecord): Promise<void> => {
    try {
        const redis = getRedisClient();
        await redis.set(key, JSON.stringify(record), { EX: config.cacheTtlSeconds });
    } catch {
        // Cache is an optimization — serve the fresh fetch regardless.
    }
};

const fetchFromYahoo = async (symbol: string): Promise<unknown> => yahooFinanceService.fetchAllModules(symbol);

/** Every result row uses the requested ticker on `data.quote.symbol` (same contract as non-proxied quotes). */

const fetchAndMaybeProxy = async (requestedSymbol: string): Promise<unknown> => {
    // NAV-sourced funds are priced from the scraped NAV — never through the ratio proxy.
    if (hasFundNavSource(requestedSymbol)) {
        return finalizePayload(await fetchFundNavQuote(requestedSymbol), requestedSymbol);
    }
    const { fetchSymbol, ratio } = resolveFetchSymbol(requestedSymbol);
    const raw = await fetchFromYahoo(fetchSymbol);
    const merged = ratio !== 1 ? applyPriceProxyToYahooData(raw, requestedSymbol, ratio, fetchSymbol) : raw;
    return finalizePayload(merged, requestedSymbol);
};

const resolveStockQuoteFromCache = async (
    symbol: string,
    cachedRecord: StockCacheRecord | null,
): Promise<StockResult> => {
    const key = getStockKey(symbol);
    const now = Date.now();

    if (!cachedRecord) {
        try {
            const freshData = await fetchAndMaybeProxy(symbol);
            const freshRecord = toCacheRecord(symbol, freshData);
            await saveRecord(key, freshRecord);
            return {
                symbol,
                status: "fresh",
                fetchedAt: freshRecord.fetchedAt,
                nextRefreshAt: freshRecord.nextRefreshAt,
                data: freshRecord.data,
            };
        } catch (error) {
            logYahooValidationFailure(symbol, error);
            return {
                symbol,
                status: "error",
                error: error instanceof Error ? error.message : "Failed to fetch stock data.",
            };
        }
    }

    if (now < cachedRecord.nextRefreshAt) {
        return {
            symbol,
            status: "cached",
            fetchedAt: cachedRecord.fetchedAt,
            nextRefreshAt: cachedRecord.nextRefreshAt,
            data: finalizePayload(cachedRecord.data, symbol),
        };
    }

    try {
        const freshData = await fetchAndMaybeProxy(symbol);
        const freshRecord = toCacheRecord(symbol, freshData);
        await saveRecord(key, freshRecord);
        return {
            symbol,
            status: "fresh",
            fetchedAt: freshRecord.fetchedAt,
            nextRefreshAt: freshRecord.nextRefreshAt,
            data: freshRecord.data,
        };
    } catch (error) {
        logYahooValidationFailure(symbol, error);
        return {
            symbol,
            status: "stale_on_error",
            fetchedAt: cachedRecord.fetchedAt,
            nextRefreshAt: cachedRecord.nextRefreshAt,
            data: finalizePayload(cachedRecord.data, symbol),
            error: error instanceof Error ? error.message : "Refresh failed, using stale cache.",
        };
    }
};

export const getStockQuote = async (symbolInput: string): Promise<StockResult> => {
    const symbol = symbolInput.trim().toUpperCase();
    const redis = getRedisClient();
    let cachedRecord: StockCacheRecord | null = null;
    try {
        cachedRecord = parseCachedRecord(await redis.get(getStockKey(symbol)));
    } catch {
        // Redis unavailable — will fetch fresh from Yahoo
    }
    return resolveStockQuoteFromCache(symbol, cachedRecord);
};

export const getStockQuotes = async (symbolInputs: string[]): Promise<StockResult[]> => {
    if (symbolInputs.length === 0) {
        return [];
    }
    const symbols = symbolInputs.map((s) => s.trim().toUpperCase());
    const redis = getRedisClient();
    const keys = symbols.map(getStockKey);
    let raws: (string | null)[];
    try {
        if (typeof redis.mGet === "function") {
            raws = await redis.mGet(keys);
        } else {
            raws = await Promise.all(keys.map((k) => redis.get(k)));
        }
    } catch {
        raws = keys.map(() => null);
    }
    return Promise.all(symbols.map((sym, i) => resolveStockQuoteFromCache(sym, parseCachedRecord(raws[i] ?? null))));
};
