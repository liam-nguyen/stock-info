import { config } from "../config";
import { getRedisClient } from "../lib/redis";
import { parseCachedRecord, type CacheRecordShape } from "../lib/cacheBase";

export type CacheSourceStatus = "fresh" | "cached" | "stale_on_error" | "error";

// ── Treasury ──

const TREASURY_CSV_URL =
  "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/2026/all?type=daily_treasury_yield_curve&field_tdr_date_value=2026";

export interface TreasuryRate {
  maturity: string;   // e.g. "1 Mo", "2 Yr", "10 Yr"
  symbol: string;     // e.g. "US1M", "US2Y", "US10Y"
  yieldPct: number;
}

export interface MortgageRate {
  product: string;    // e.g. "30-Year Fixed", "15-Year Fixed"
  symbol: string;     // e.g. "M30", "M15"
  ratePct: number;
  aprPct: number | null;
}

export interface RatesData {
  date: string | null;               // treasury data date
  treasury: TreasuryRate[];
  mortgage: MortgageRate[];
}

export interface RatesCacheRecord extends CacheRecordShape {
  fetchedAt: number;
  nextRefreshAt: number;
  source: "treasury-gov";
  data: RatesData;
}

export interface RatesResult {
  status: CacheSourceStatus;
  fetchedAt?: number;
  nextRefreshAt?: number;
  data?: RatesData;
  error?: string;
}

const CACHE_TTL = config.cacheTtlSeconds;
const CACHE_KEY = "stock-api:rates";

// ── Helpers ──

const TREASURY_COLUMNS: { label: string; symbol: string }[] = [
  { label: "1 Mo", symbol: "US1M" },
  { label: "1.5 Month", symbol: "US1.5M" },
  { label: "2 Mo", symbol: "US2M" },
  { label: "3 Mo", symbol: "US3M" },
  { label: "4 Mo", symbol: "US4M" },
  { label: "6 Mo", symbol: "US6M" },
  { label: "1 Yr", symbol: "US1Y" },
  { label: "2 Yr", symbol: "US2Y" },
  { label: "3 Yr", symbol: "US3Y" },
  { label: "5 Yr", symbol: "US5Y" },
  { label: "7 Yr", symbol: "US7Y" },
  { label: "10 Yr", symbol: "US10Y" },
  { label: "20 Yr", symbol: "US20Y" },
  { label: "30 Yr", symbol: "US30Y" },
];

function parseCSVLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const ch of line) {
    if (ch === '"') { inQuotes = !inQuotes; continue; }
    if (ch === "," && !inQuotes) { result.push(current.trim()); current = ""; continue; }
    current += ch;
  }
  result.push(current.trim());
  return result;
}

async function fetchTreasuryRates(): Promise<{ date: string; treasury: TreasuryRate[] }> {
  const resp = await fetch(TREASURY_CSV_URL, { signal: AbortSignal.timeout(15000) });
  if (!resp.ok) throw new Error(`Treasury.gov HTTP ${resp.status}`);
  const text = await resp.text();
  const lines = text.trim().split("\n");
  if (lines.length < 2) throw new Error("No treasury data rows");

  const header = parseCSVLine(lines[0]).map(h => h.replace(/"/g, "").trim());
  const colMap = new Map<string, number>();
  header.forEach((h, i) => colMap.set(h, i));

  // CSV is newest-first (descending date); lines[1] is the latest
  const latestRow = parseCSVLine(lines[1]);
  const date = latestRow[0] ?? "";

  const treasury: TreasuryRate[] = [];
  for (const { label, symbol } of TREASURY_COLUMNS) {
    const idx = colMap.get(label);
    if (idx != null && idx < latestRow.length) {
      const val = parseFloat(latestRow[idx]);
      if (!isNaN(val)) {
        treasury.push({ maturity: label, symbol, yieldPct: val });
      }
    }
  }

  return { date, treasury };
}

// ── Mortgage rates from Bankrate ──

const MORTGAGE_PRODUCTS: { product: string; symbol: string; patterns: RegExp[] }[] = [
  { product: "30-Year Fixed", symbol: "M30", patterns: [/30[- ]Year Fixed[^0-9]*?([0-9]+\.[0-9]+)%/i] },
  { product: "20-Year Fixed", symbol: "M20", patterns: [/20[- ]Year Fixed[^0-9]*?([0-9]+\.[0-9]+)%/i] },
  { product: "15-Year Fixed", symbol: "M15", patterns: [/15[- ]Year Fixed[^0-9]*?([0-9]+\.[0-9]+)%/i] },
  { product: "10-Year Fixed", symbol: "M10", patterns: [/10[- ]Year Fixed[^0-9]*?([0-9]+\.[0-9]+)%/i] },
  { product: "30-Year FHA", symbol: "M30FHA", patterns: [/30[- ]Year FHA[^0-9]*?([0-9]+\.[0-9]+)%/i, /FHA[^0-9]*?([0-9]+\.[0-9]+)%/] },
  { product: "30-Year VA", symbol: "M30VA", patterns: [/30[- ]Year VA[^0-9]*?([0-9]+\.[0-9]+)%/i, /VA[^0-9]*?([0-9]+\.[0-9]+)%/] },
  { product: "30-Year Jumbo", symbol: "M30J", patterns: [/30[- ]Year Jumbo[^0-9]*?([0-9]+\.[0-9]+)%/i, /Jumbo[^0-9]*?([0-9]+\.[0-9]+)%/] },
];

async function fetchMortgageRates(): Promise<MortgageRate[]> {
  const resp = await fetch("https://www.bankrate.com/mortgages/mortgage-rates/", {
    signal: AbortSignal.timeout(12000),
    headers: { "User-Agent": "Mozilla/5.0 (compatible; stock-api/1.0)" },
  });
  if (!resp.ok) throw new Error(`Bankrate HTTP ${resp.status}`);
  const html = await resp.text();

  const rates: MortgageRate[] = [];
  for (const { product, symbol, patterns } of MORTGAGE_PRODUCTS) {
    let rate: number | null = null;
    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match) {
        rate = parseFloat(match[1]);
        break;
      }
    }
    if (rate != null && !isNaN(rate)) {
      rates.push({ product, symbol, ratePct: rate, aprPct: null });
    }
  }

  return rates;
}

// ── Cache helpers ──

function buildNextRefreshAt(): number {
  // Treasury updates once per weekday afternoon; mortgage rates are daily.
  // Refresh every 60 minutes with jitter — no market session dependency.
  const jitter = Math.floor(Math.random() * 15 * 60 * 1000);
  return Date.now() + 60 * 60 * 1000 + jitter;
}

function toCacheRecord(data: RatesData): RatesCacheRecord {
  const fetchedAt = Date.now();
  return { symbol: "rates", fetchedAt, nextRefreshAt: buildNextRefreshAt(), source: "treasury-gov", data };
}

/**
 * Cache writes are best-effort: the service is designed to run without Redis
 * (see `ensureRedisConnected`), so a failed write must not discard data that was
 * fetched successfully.
 */
async function saveRecord(record: RatesCacheRecord): Promise<void> {
  try {
    const redis = getRedisClient();
    await redis.set(CACHE_KEY, JSON.stringify(record), { EX: CACHE_TTL });
  } catch {
    // Cache is an optimization — serve the fresh fetch regardless.
  }
}

// ── Public API ──

export async function getRates(): Promise<RatesResult> {
  const redis = getRedisClient();
  let cachedRecord: RatesCacheRecord | null = null;
  try {
    cachedRecord = parseCachedRecord(await redis.get(CACHE_KEY));
  } catch {
    // Redis unavailable
  }

  const now = Date.now();

  // No cache — fetch fresh
  if (!cachedRecord) {
    try {
      return await fetchAndCache();
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error.message : "Failed to fetch rates." };
    }
  }

  // Cache still fresh
  if (now < cachedRecord.nextRefreshAt) {
    return { status: "cached", fetchedAt: cachedRecord.fetchedAt, nextRefreshAt: cachedRecord.nextRefreshAt, data: cachedRecord.data };
  }

  // Cache stale — refresh in background, serve stale
  try {
    const fresh = await fetchAndCache();
    return fresh;
  } catch (error) {
    return {
      status: "stale_on_error",
      fetchedAt: cachedRecord.fetchedAt,
      nextRefreshAt: cachedRecord.nextRefreshAt,
      data: cachedRecord.data,
      error: error instanceof Error ? error.message : "Refresh failed, using stale cache.",
    };
  }
}

async function fetchAndCache(): Promise<RatesResult> {
  const { date, treasury } = await fetchTreasuryRates();
  let mortgage: MortgageRate[] = [];
  try {
    mortgage = await fetchMortgageRates();
  } catch {
    // Mortgage rates are a nice-to-have; don't fail the whole request
  }

  const data: RatesData = { date, treasury, mortgage };
  const record = toCacheRecord(data);
  await saveRecord(record);
  return { status: "fresh", fetchedAt: record.fetchedAt, nextRefreshAt: record.nextRefreshAt, data };
}
