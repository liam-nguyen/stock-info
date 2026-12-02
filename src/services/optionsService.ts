import { config } from "../config";
import { computeNextRefreshAt } from "../lib/marketSession";
import { getRedisClient } from "../lib/redis";
import { applyPriceProxyToYahooData, resolveFetchSymbol } from "../lib/symbolProxy";
import { CacheRecordShape, finalizePayload, parseCachedRecord } from "../lib/cacheBase";
import { YahooFinanceService } from "./YahooFinanceService";

export type OptionsCacheSourceStatus = "fresh" | "cached" | "stale_on_error" | "error";

const yahooFinanceService = new YahooFinanceService();

export interface OptionsChainCacheRecord extends CacheRecordShape {
    symbol: string;
    fetchedAt: number;
    nextRefreshAt: number;
    source: "yahoo-finance2";
    data: unknown;
}

export interface OptionsChainResult {
    symbol: string;
    status: OptionsCacheSourceStatus;
    fetchedAt?: number;
    nextRefreshAt?: number;
    data?: unknown;
    error?: string;
    proxyBy?: string;
}

export interface OptionContractCacheRecord extends CacheRecordShape {
    symbol: string;
    fetchedAt: number;
    nextRefreshAt: number;
    source: "yahoo-finance2";
    data: unknown;
}

export interface OptionContractResult {
    symbol: string;
    status: OptionsCacheSourceStatus;
    fetchedAt?: number;
    nextRefreshAt?: number;
    data?: unknown;
    error?: string;
}

function logYahooValidationFailure(label: string, error: unknown): void {
    if (error === null || typeof error !== "object") {
        return;
    }
    const msg = error instanceof Error ? error.message : "";
    if (msg !== "Failed Yahoo Schema validation") {
        return;
    }
    const withExtras = error as Error & { errors?: unknown };
    console.error(`[stock-api] Yahoo schema validation failed for ${label}`, withExtras.errors ?? error);
}

const getOptionsChainKey = (underlying: string, date?: string): string =>
    date
        ? `${config.redisOptionsKeyPrefix}:${underlying}:${date}`
        : `${config.redisOptionsKeyPrefix}:${underlying}`;

const getOptionContractKey = (occ: string): string =>
    `${config.redisOptionsKeyPrefix}:quote:${occ}`;

const buildNextRefreshAt = (fromMs: number): number => computeNextRefreshAt(fromMs);

const toChainRecord = (symbol: string, data: unknown): OptionsChainCacheRecord => {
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
const saveChainRecord = async (key: string, record: OptionsChainCacheRecord): Promise<void> => {
    try {
        const redis = getRedisClient();
        await redis.set(key, JSON.stringify(record), { EX: config.optionsCacheTtlSeconds });
    } catch {
        // Cache is an optimization — serve the fresh fetch regardless.
    }
};

const saveContractRecord = async (key: string, record: OptionContractCacheRecord): Promise<void> => {
    try {
        const redis = getRedisClient();
        await redis.set(key, JSON.stringify(record), { EX: config.optionsCacheTtlSeconds });
    } catch {
        // Cache is an optimization — serve the fresh fetch regardless.
    }
};

const fetchOptionsChainFromYahoo = async (requestedSymbol: string, query?: { date?: string }): Promise<{ data: unknown; proxyBy?: string }> => {
    const { fetchSymbol, ratio } = resolveFetchSymbol(requestedSymbol);
    const raw = await yahooFinanceService.options(fetchSymbol, query);
    const merged =
        ratio !== 1 ? applyPriceProxyToYahooData(raw, requestedSymbol, ratio, fetchSymbol) : raw;
    const finalized = finalizePayload(merged, requestedSymbol);
    return ratio !== 1
        ? { data: finalized, proxyBy: fetchSymbol.toUpperCase() }
        : { data: finalized };
};

function normalizeStandaloneQuote(data: unknown): unknown {
    if (Array.isArray(data) && data.length > 0 && typeof data[0] === "object" && data[0] !== null) {
        return data[0];
    }
    return data;
}

export const getOptionsChain = async (underlyingInput: string, query?: { date?: string }): Promise<OptionsChainResult> => {
    const symbol = underlyingInput.trim().toUpperCase();
    const redis = getRedisClient();
    const date = query?.date;
    const key = getOptionsChainKey(symbol, date);
    let cachedRecord: OptionsChainCacheRecord | null = null;
    try {
        cachedRecord = parseCachedRecord<OptionsChainCacheRecord>(await redis.get(key));
    } catch {
        // Redis unavailable — will fetch fresh from Yahoo
    }
    const now = Date.now();

    if (!cachedRecord) {
        try {
            const { data, proxyBy } = await fetchOptionsChainFromYahoo(symbol, query);
            const freshRecord = toChainRecord(symbol, data);
            await saveChainRecord(key, freshRecord);
            return {
                symbol,
                status: "fresh",
                fetchedAt: freshRecord.fetchedAt,
                nextRefreshAt: freshRecord.nextRefreshAt,
                data: freshRecord.data,
                ...(proxyBy !== undefined ? { proxyBy } : {}),
            };
        } catch (error) {
            logYahooValidationFailure(symbol, error);
            return {
                symbol,
                status: "error",
                error: error instanceof Error ? error.message : "Failed to fetch options chain.",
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
        const { data, proxyBy } = await fetchOptionsChainFromYahoo(symbol, query);
        const freshRecord = toChainRecord(symbol, data);
        await saveChainRecord(key, freshRecord);
        return {
            symbol,
            status: "fresh",
            fetchedAt: freshRecord.fetchedAt,
            nextRefreshAt: freshRecord.nextRefreshAt,
            data: freshRecord.data,
            ...(proxyBy !== undefined ? { proxyBy } : {}),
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

const toContractRecord = (symbol: string, data: unknown): OptionContractCacheRecord => {
    const fetchedAt = Date.now();
    return {
        symbol,
        fetchedAt,
        nextRefreshAt: buildNextRefreshAt(fetchedAt),
        source: "yahoo-finance2",
        data,
    };
};

export const getOptionContractQuote = async (occInput: string): Promise<OptionContractResult> => {
    const symbol = occInput.trim().toUpperCase();
    const redis = getRedisClient();
    const key = getOptionContractKey(symbol);
    let cachedRecord: OptionContractCacheRecord | null = null;
    try {
        cachedRecord = parseCachedRecord<OptionContractCacheRecord>(await redis.get(key));
    } catch {
        // Redis unavailable — will fetch fresh from Yahoo
    }
    const now = Date.now();

    const finalize = (d: unknown) => normalizeStandaloneQuote(d);

    if (!cachedRecord) {
        try {
            const raw = await yahooFinanceService.quote(symbol);
            const data = finalize(raw);
            const freshRecord = toContractRecord(symbol, data);
            await saveContractRecord(key, freshRecord);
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
                error: error instanceof Error ? error.message : "Failed to fetch option quote.",
            };
        }
    }

    if (now < cachedRecord.nextRefreshAt) {
        return {
            symbol,
            status: "cached",
            fetchedAt: cachedRecord.fetchedAt,
            nextRefreshAt: cachedRecord.nextRefreshAt,
            data: finalize(cachedRecord.data),
        };
    }

    try {
        const raw = await yahooFinanceService.quote(symbol);
        const data = finalize(raw);
        const freshRecord = toContractRecord(symbol, data);
        await saveContractRecord(key, freshRecord);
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
            data: finalize(cachedRecord.data),
            error: error instanceof Error ? error.message : "Refresh failed, using stale cache.",
        };
    }
};
