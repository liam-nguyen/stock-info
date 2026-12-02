import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { config } from "../src/config";
import { callsForUrl, installFetch, jsonResponse } from "./helpers/fetchFake";
import { lastSetCall, redisState, seedRaw, seedRecord } from "./helpers/redisFake";

vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));

import { getBullionQuote, getBullionQuotes } from "../src/services/bullionService";

const XAU_KEY = "stock-api:bullion:XAU";
const XAG_KEY = "stock-api:bullion:XAG";

function bullionRecord(
  symbol: string,
  overrides: { fetchedAt?: number; nextRefreshAt?: number; data?: unknown } = {},
) {
  return {
    symbol,
    fetchedAt: overrides.fetchedAt ?? Date.now() - 5_000,
    nextRefreshAt: overrides.nextRefreshAt ?? Date.now() + 60_000,
    source: "gold-api",
    data: overrides.data ?? { symbol, name: "Gold (Spot)", price: 2400.5 },
  };
}

interface BullionFetchOptions {
  price?: unknown;
  status?: number;
  throws?: unknown;
}

function installBullionFetch(options: BullionFetchOptions = {}): void {
  installFetch((url) => {
    if (!url.includes("gold-api.com")) {
      throw new Error(`unexpected fetch URL in test: ${url}`);
    }
    if (options.throws !== undefined) {
      throw options.throws;
    }
    const symbol = url.endsWith("/XAU") ? "XAU" : "XAG";
    return jsonResponse(options.price ?? { symbol, price: 2400.5, updatedAt: "2026-09-25T12:00:00Z" }, options.status ?? 200);
  });
}

beforeEach(() => {
  redisState.reset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getBullionQuote", () => {
  it("fetches a fresh spot price and caches it", async () => {
    installBullionFetch();

    const result = await getBullionQuote(" xau ");

    expect(result).toEqual({
      symbol: "XAU",
      status: "fresh",
      fetchedAt: expect.any(Number),
      nextRefreshAt: expect.any(Number),
      data: { symbol: "XAU", name: "Gold (Spot)", price: 2400.5, updatedAt: "2026-09-25T12:00:00Z" },
    });
    expect(lastSetCall()?.key).toBe(XAU_KEY);
    expect(lastSetCall()?.options).toEqual({ EX: config.cacheTtlSeconds });
  });

  it("defaults a missing price to zero", async () => {
    installBullionFetch({ price: { symbol: "XAU" } });

    const result = await getBullionQuote("XAU");

    expect(result.data?.price).toBe(0);
    expect(result.data?.updatedAt).toBeUndefined();
  });

  it("rejects unsupported symbols without fetching or caching", async () => {
    installBullionFetch();

    const result = await getBullionQuote("btc");

    expect(result).toEqual({
      symbol: "BTC",
      status: "error",
      error: "Unknown bullion symbol: BTC. Supported: XAU, XAG",
    });
    expect(callsForUrl("gold-api.com")).toHaveLength(0);
    expect(redisState.getCalls).toHaveLength(0);
  });

  it("serves a still-fresh cache record without fetching", async () => {
    installBullionFetch();
    seedRecord(XAU_KEY, bullionRecord("XAU"));

    const result = await getBullionQuote("XAU");

    expect(result.status).toBe("cached");
    expect(result.data?.price).toBe(2400.5);
    expect(callsForUrl("gold-api.com")).toHaveLength(0);
  });

  it("refreshes a stale cache record", async () => {
    installBullionFetch();
    seedRecord(XAU_KEY, bullionRecord("XAU", { nextRefreshAt: Date.now() - 1_000 }));

    const result = await getBullionQuote("XAU");

    expect(result.status).toBe("fresh");
    expect(callsForUrl("gold-api.com")).toHaveLength(1);
    expect(lastSetCall()?.key).toBe(XAU_KEY);
  });

  it("serves the stale cache record when the refresh fails", async () => {
    installBullionFetch({ status: 500 });
    const stale = bullionRecord("XAU", { nextRefreshAt: Date.now() - 1_000 });
    seedRecord(XAU_KEY, stale);

    const result = await getBullionQuote("XAU");

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("HTTP 500 from gold-api for XAU");
    expect(result.fetchedAt).toBe(stale.fetchedAt);
    expect(result.data).toEqual(stale.data);
  });

  it("maps an upstream HTTP failure with no cache to an error result", async () => {
    installBullionFetch({ status: 503 });

    const result = await getBullionQuote("XAU");

    expect(result).toEqual({ symbol: "XAU", status: "error", error: "HTTP 503 from gold-api for XAU" });
    expect(redisState.setCalls).toHaveLength(0);
  });

  it("uses the generic error message when a non-Error is thrown", async () => {
    installBullionFetch({ throws: "socket closed" });

    const result = await getBullionQuote("XAU");

    expect(result).toEqual({ symbol: "XAU", status: "error", error: "Failed to fetch bullion price." });
  });

  it("treats redis read failures and malformed entries as a cache miss", async () => {
    installBullionFetch();
    redisState.failGet = true;

    expect((await getBullionQuote("XAU")).status).toBe("fresh");

    redisState.reset();
    seedRaw(XAU_KEY, "{broken json");
    expect((await getBullionQuote("XAU")).status).toBe("fresh");
  });

  it("still serves fresh data when the cache write fails (redis down)", async () => {
    installBullionFetch();
    redisState.failSet = true;

    const result = await getBullionQuote("XAU");

    expect(result.status).toBe("fresh");
    expect(result.data?.price).toBe(2400.5);
  });

  it("uses the generic stale message when a non-Error is thrown during refresh", async () => {
    installBullionFetch({ throws: "socket closed" });
    seedRecord(XAU_KEY, bullionRecord("XAU", { nextRefreshAt: Date.now() - 1_000 }));

    const result = await getBullionQuote("XAU");

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("Refresh failed, using stale cache.");
  });
});

describe("getBullionQuotes", () => {
  it("returns an empty list for an empty input", async () => {
    await expect(getBullionQuotes([])).resolves.toEqual([]);
  });

  it("resolves supported symbols from the cache in one mGet round trip", async () => {
    installBullionFetch();
    seedRecord(XAU_KEY, bullionRecord("XAU"));
    seedRecord(XAG_KEY, bullionRecord("XAG", { data: { symbol: "XAG", name: "Silver (Spot)", price: 30 } }));

    const results = await getBullionQuotes(["xau", "xag"]);

    expect(results.map((result) => [result.symbol, result.status])).toEqual([
      ["XAU", "cached"],
      ["XAG", "cached"],
    ]);
    expect(redisState.mGetCalls).toEqual([[XAU_KEY, XAG_KEY]]);
    expect(callsForUrl("gold-api.com")).toHaveLength(0);
  });

  it("filters out unsupported symbols instead of erroring", async () => {
    installBullionFetch();

    const results = await getBullionQuotes(["XAU", "BTC", "XAG"]);

    expect(results.map((result) => result.symbol)).toEqual(["XAU", "XAG"]);
    expect(callsForUrl("gold-api.com")).toHaveLength(2);
  });

  it("falls back to per-key gets when the client has no mGet", async () => {
    installBullionFetch();
    redisState.exposeMGet = false;
    seedRecord(XAU_KEY, bullionRecord("XAU"));

    const results = await getBullionQuotes(["XAU", "XAG"]);

    expect(results.map((result) => result.status)).toEqual(["cached", "fresh"]);
    expect(redisState.getCalls).toEqual([XAU_KEY, XAG_KEY]);
  });

  it("fetches everything when mGet fails", async () => {
    installBullionFetch();
    seedRecord(XAU_KEY, bullionRecord("XAU"));
    redisState.failMGet = true;

    const results = await getBullionQuotes(["XAU", "XAG"]);

    expect(results.map((result) => result.status)).toEqual(["fresh", "fresh"]);
    expect(callsForUrl("gold-api.com")).toHaveLength(2);
  });
});
