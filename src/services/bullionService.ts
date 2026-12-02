import { config } from "../config";
import { computeNextRefreshAt } from "../lib/marketSession";
import { getRedisClient } from "../lib/redis";
import { parseCachedRecord, type CacheRecordShape } from "../lib/cacheBase";

const GOLD_API = "https://api.gold-api.com/price/XAU";
const SILVER_API = "https://api.gold-api.com/price/XAG";

export type CacheSourceStatus = "fresh" | "cached" | "stale_on_error" | "error";

export interface BullionData {
  symbol: string;
  name: string;
  price: number;
  updatedAt?: string;
}

export interface BullionCacheRecord extends CacheRecordShape {
  symbol: string;
  fetchedAt: number;
  nextRefreshAt: number;
  source: "gold-api";
  data: BullionData;
}

export interface BullionResult {
  symbol: string;
  status: CacheSourceStatus;
  fetchedAt?: number;
  nextRefreshAt?: number;
  data?: BullionData;
  error?: string;
}

const CACHE_TTL = config.cacheTtlSeconds;
const bullionSymbols: Record<string, { name: string; url: string }> = {
  XAU: { name: "Gold (Spot)", url: GOLD_API },
  XAG: { name: "Silver (Spot)", url: SILVER_API },
};

const getCacheKey = (symbol: string): string => `stock-api:bullion:${symbol}`;

const buildNextRefreshAt = (fromMs: number): number => computeNextRefreshAt(fromMs);

async function fetchBullionPrice(symbol: string): Promise<BullionData> {
  const info = bullionSymbols[symbol];
  if (!info) throw new Error(`Unknown bullion symbol: ${symbol}`);

  const resp = await fetch(info.url, { signal: AbortSignal.timeout(10000) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} from gold-api for ${symbol}`);

  const json = await resp.json();
  return {
    symbol,
    name: info.name,
    price: json.price ?? 0,
    updatedAt: json.updatedAt,
  };
}

const toCacheRecord = (symbol: string, data: BullionData): BullionCacheRecord => {
  const fetchedAt = Date.now();
  return {
    symbol,
    fetchedAt,
    nextRefreshAt: buildNextRefreshAt(fetchedAt),
    source: "gold-api",
    data,
  };
};

/**
 * Cache writes are best-effort: the service is designed to run without Redis
 * (see `ensureRedisConnected`), so a failed write must not discard data that was
 * fetched successfully.
 */
const saveRecord = async (key: string, record: BullionCacheRecord): Promise<void> => {
  try {
    const redis = getRedisClient();
    await redis.set(key, JSON.stringify(record), { EX: CACHE_TTL });
  } catch {
    // Cache is an optimization — serve the fresh fetch regardless.
  }
};

async function resolveFromCache(symbol: string, cachedRecord: BullionCacheRecord | null): Promise<BullionResult> {
  const key = getCacheKey(symbol);
  const now = Date.now();

  if (!cachedRecord) {
    try {
      const freshData = await fetchBullionPrice(symbol);
      const freshRecord = toCacheRecord(symbol, freshData);
      await saveRecord(key, freshRecord);
      return { symbol, status: "fresh", fetchedAt: freshRecord.fetchedAt, nextRefreshAt: freshRecord.nextRefreshAt, data: freshData };
    } catch (error) {
      return { symbol, status: "error", error: error instanceof Error ? error.message : "Failed to fetch bullion price." };
    }
  }

  if (now < cachedRecord.nextRefreshAt) {
    return { symbol, status: "cached", fetchedAt: cachedRecord.fetchedAt, nextRefreshAt: cachedRecord.nextRefreshAt, data: cachedRecord.data };
  }

  try {
    const freshData = await fetchBullionPrice(symbol);
    const freshRecord = toCacheRecord(symbol, freshData);
    await saveRecord(key, freshRecord);
    return { symbol, status: "fresh", fetchedAt: freshRecord.fetchedAt, nextRefreshAt: freshRecord.nextRefreshAt, data: freshData };
  } catch (error) {
    return {
      symbol,
      status: "stale_on_error",
      fetchedAt: cachedRecord.fetchedAt,
      nextRefreshAt: cachedRecord.nextRefreshAt,
      data: cachedRecord.data,
      error: error instanceof Error ? error.message : "Refresh failed, using stale cache.",
    };
  }
}

export async function getBullionQuote(symbolInput: string): Promise<BullionResult> {
  const symbol = symbolInput.trim().toUpperCase();
  if (!bullionSymbols[symbol]) {
    return { symbol, status: "error", error: `Unknown bullion symbol: ${symbol}. Supported: ${Object.keys(bullionSymbols).join(", ")}` };
  }
  const redis = getRedisClient();
  let cachedRecord: BullionCacheRecord | null = null;
  try {
    cachedRecord = parseCachedRecord(await redis.get(getCacheKey(symbol)));
  } catch {
    // Redis unavailable
  }
  return resolveFromCache(symbol, cachedRecord);
}

export async function getBullionQuotes(symbolInputs: string[]): Promise<BullionResult[]> {
  if (symbolInputs.length === 0) return [];
  const symbols = symbolInputs.map((s) => s.trim().toUpperCase()).filter((s) => bullionSymbols[s]);
  const redis = getRedisClient();
  const keys = symbols.map(getCacheKey);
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
  return Promise.all(symbols.map((sym, i) => resolveFromCache(sym, parseCachedRecord(raws[i] ?? null))));
}
