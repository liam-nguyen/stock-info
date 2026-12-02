import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { config } from "../src/config";
import { callsForUrl, installFetch, textResponse } from "./helpers/fetchFake";
import { lastSetCall, redisState, seedRaw, seedRecord } from "./helpers/redisFake";

vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));

import { getRates } from "../src/services/ratesService";

const CACHE_KEY = "stock-api:rates";

/**
 * Treasury CSV as served by treasury.gov: newest row first, quoted header.
 * The latest row exercises the skip paths — an empty cell ("3 Mo"), a
 * non-numeric cell ("6 Mo") and a column the row does not reach ("30 Yr").
 */
const TREASURY_CSV = [
  'Date,"1 Mo","1.5 Month","2 Mo","3 Mo","4 Mo","6 Mo","1 Yr","2 Yr","3 Yr","5 Yr","7 Yr","10 Yr","20 Yr","30 Yr"',
  "09/25/2026,4.10,4.12,4.15,,4.22,n/a,4.40,4.45,4.50,4.60,4.70,4.80,4.90",
  "09/24/2026,4.05,4.07,4.10,4.15,4.17,4.25,4.35,4.40,4.45,4.55,4.65,4.75,4.85,4.95",
].join("\n");

const BANKRATE_HTML = `
<table>
  <tr><td>30-Year Fixed</td><td>6.31%</td></tr>
  <tr><td>20-Year Fixed</td><td>6.05%</td></tr>
  <tr><td>15-Year Fixed</td><td>5.55%</td></tr>
  <tr><td>10-Year Fixed</td><td>5.25%</td></tr>
  <tr><td>30-Year FHA</td><td>6.10%</td></tr>
  <tr><td>30-Year VA</td><td>5.95%</td></tr>
  <tr><td>30-Year Jumbo</td><td>6.55%</td></tr>
</table>`;

interface RatesFetchOptions {
  treasuryBody?: string;
  treasuryStatus?: number;
  treasuryThrows?: unknown;
  mortgageBody?: string;
  mortgageStatus?: number;
}

function installRatesFetch(options: RatesFetchOptions = {}): void {
  installFetch((url) => {
    if (url.includes("home.treasury.gov")) {
      if (options.treasuryThrows !== undefined) {
        throw options.treasuryThrows;
      }
      return textResponse(options.treasuryBody ?? TREASURY_CSV, options.treasuryStatus ?? 200);
    }
    if (url.includes("bankrate.com")) {
      return textResponse(options.mortgageBody ?? BANKRATE_HTML, options.mortgageStatus ?? 200);
    }
    throw new Error(`unexpected fetch URL in test: ${url}`);
  });
}

function ratesRecord(
  overrides: { fetchedAt?: number; nextRefreshAt?: number; data?: unknown } = {},
) {
  return {
    symbol: "rates",
    fetchedAt: overrides.fetchedAt ?? Date.now() - 5_000,
    nextRefreshAt: overrides.nextRefreshAt ?? Date.now() + 60_000,
    source: "treasury-gov",
    data: overrides.data ?? {
      date: "09/24/2026",
      treasury: [{ maturity: "10 Yr", symbol: "US10Y", yieldPct: 4.7 }],
      mortgage: [],
    },
  };
}

beforeEach(() => {
  redisState.reset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getRates", () => {
  it("parses the treasury CSV and Bankrate page, then caches the combined payload", async () => {
    installRatesFetch();

    const result = await getRates();

    expect(result.status).toBe("fresh");
    expect(result.data?.date).toBe("09/25/2026");
    expect(result.data?.treasury).toHaveLength(11);
    expect(result.data?.treasury).toContainEqual({ maturity: "1.5 Month", symbol: "US1.5M", yieldPct: 4.12 });
    expect(result.data?.treasury).toContainEqual({ maturity: "10 Yr", symbol: "US10Y", yieldPct: 4.8 });
    // empty ("3 Mo"), non-numeric ("6 Mo") and out-of-range ("30 Yr") cells are skipped
    expect(result.data?.treasury.map((rate) => rate.symbol)).not.toContain("US3M");
    expect(result.data?.treasury.map((rate) => rate.symbol)).not.toContain("US6M");
    expect(result.data?.treasury.map((rate) => rate.symbol)).not.toContain("US30Y");

    expect(result.data?.mortgage.map((rate) => [rate.symbol, rate.ratePct])).toEqual([
      ["M30", 6.31],
      ["M20", 6.05],
      ["M15", 5.55],
      ["M10", 5.25],
      ["M30FHA", 6.1],
      ["M30VA", 5.95],
      ["M30J", 6.55],
    ]);
    expect(result.data?.mortgage.every((rate) => rate.aprPct === null)).toBe(true);

    expect(lastSetCall()?.key).toBe(CACHE_KEY);
    expect(lastSetCall()?.options).toEqual({ EX: config.cacheTtlSeconds });

    expect(callsForUrl("home.treasury.gov")[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(callsForUrl("bankrate.com")[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("uses the generic FHA/VA/Jumbo patterns when the product label is absent", async () => {
    installRatesFetch({
      mortgageBody: "<div>FHA rates start at 6.10%</div><div>VA loans from 5.95%</div><div>Jumbo at 6.55%</div>",
    });

    const result = await getRates();

    expect(result.data?.mortgage.map((rate) => [rate.symbol, rate.ratePct])).toEqual([
      ["M30FHA", 6.1],
      ["M30VA", 5.95],
      ["M30J", 6.55],
    ]);
  });

  it("omits products that are not present on the page", async () => {
    installRatesFetch({ mortgageBody: "<div>30-Year Fixed</div><div>6.31%</div>" });

    const result = await getRates();

    expect(result.data?.mortgage).toEqual([{ product: "30-Year Fixed", symbol: "M30", ratePct: 6.31, aprPct: null }]);
  });

  it("keeps treasury rates when the mortgage page is unavailable", async () => {
    installRatesFetch({ mortgageStatus: 500 });

    const result = await getRates();

    expect(result.status).toBe("fresh");
    expect(result.data?.mortgage).toEqual([]);
    expect(result.data?.treasury.length).toBeGreaterThan(0);
  });

  it("maps a treasury HTTP failure to an error result", async () => {
    installRatesFetch({ treasuryStatus: 503 });

    const result = await getRates();

    expect(result).toEqual({ status: "error", error: "Treasury.gov HTTP 503" });
    expect(redisState.setCalls).toHaveLength(0);
  });

  it("maps a treasury payload with no data rows to an error result", async () => {
    installRatesFetch({ treasuryBody: "Date,1 Mo" });

    const result = await getRates();

    expect(result).toEqual({ status: "error", error: "No treasury data rows" });
  });

  it("uses the generic error message when a non-Error is thrown", async () => {
    installRatesFetch({ treasuryThrows: "network down" });

    const result = await getRates();

    expect(result).toEqual({ status: "error", error: "Failed to fetch rates." });
  });

  it("serves a still-fresh cache record without fetching", async () => {
    installRatesFetch();

    seedRecord(CACHE_KEY, ratesRecord());
    const result = await getRates();

    expect(result.status).toBe("cached");
    expect(result.data?.treasury).toHaveLength(1);
    expect(callsForUrl("home.treasury.gov")).toHaveLength(0);
  });

  it("refreshes a stale cache record", async () => {
    installRatesFetch();
    seedRecord(CACHE_KEY, ratesRecord({ nextRefreshAt: Date.now() - 1_000 }));

    const result = await getRates();

    expect(result.status).toBe("fresh");
    expect(callsForUrl("home.treasury.gov")).toHaveLength(1);
    expect(lastSetCall()?.key).toBe(CACHE_KEY);
  });

  it("serves the stale cache record when the refresh fails", async () => {
    installRatesFetch({ treasuryStatus: 500 });
    const stale = ratesRecord({ nextRefreshAt: Date.now() - 1_000 });
    seedRecord(CACHE_KEY, stale);

    const result = await getRates();

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("Treasury.gov HTTP 500");
    expect(result.fetchedAt).toBe(stale.fetchedAt);
    expect(result.data).toEqual(stale.data);
  });

  it("treats redis read failures and malformed entries as a cache miss", async () => {
    installRatesFetch();
    redisState.failGet = true;

    expect((await getRates()).status).toBe("fresh");

    redisState.reset();
    seedRaw(CACHE_KEY, "{broken json");
    expect((await getRates()).status).toBe("fresh");
  });

  it("still serves fresh data when the cache write fails (redis down)", async () => {
    installRatesFetch();
    redisState.failSet = true;

    const result = await getRates();

    expect(result.status).toBe("fresh");
    expect(result.data?.date).toBe("09/25/2026");
  });

  it("uses the generic stale message when a non-Error is thrown during refresh", async () => {
    installRatesFetch({ treasuryThrows: "network down" });
    seedRecord(CACHE_KEY, ratesRecord({ nextRefreshAt: Date.now() - 1_000 }));

    const result = await getRates();

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("Refresh failed, using stale cache.");
  });
});
