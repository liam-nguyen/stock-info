import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { config } from "../src/config";
import { fetchState, installFetch, jsonResponse } from "./helpers/fetchFake";
import { lastSetCall, redisState, seedRaw, seedRecord } from "./helpers/redisFake";
import { yahooState } from "./helpers/yahooFake";

vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));
vi.mock("yahoo-finance2", () => import("./helpers/yahooFake"));

import { getStockQuote, getStockQuotes } from "../src/services/stockService";

const CACHE_KEY = "stock-api:stock:AAPL";

const FUND_BODY = {
  ok: true,
  symbol: "NHFSMKX98",
  fund: {
    symbol: "NHFSMKX98",
    name: "NH Fidelity 500 Index Portfolio",
    unit_value: 79.1,
    unit_value_asof: "2026-09-25",
    change: 0.4,
    change_pct: 0.51,
    ytd_returns: 14.01,
    fetched_at: "2026-09-26T02:10:00.000Z",
  },
  meta: { cached: true, stale: false },
};

function stockRecord(
  symbol: string,
  overrides: { fetchedAt?: number; nextRefreshAt?: number; data?: unknown } = {},
) {
  return {
    symbol,
    fetchedAt: overrides.fetchedAt ?? Date.now() - 5_000,
    nextRefreshAt: overrides.nextRefreshAt ?? Date.now() + 60_000,
    source: "yahoo-finance2",
    data: overrides.data ?? { quote: { symbol, regularMarketPrice: 100 } },
  };
}

function primeYahooModules() {
  yahooState.setResult("quote", { symbol: "aapl", regularMarketPrice: 123 });
  yahooState.setResult("insights", { insights: true });
  yahooState.setResult("quoteSummary", { summary: true });
  yahooState.setResult("recommendationsBySymbol", { recs: true });
  yahooState.setResult("fundamentalsTimeSeries", [{ period: "Q" }]);
}

beforeEach(() => {
  redisState.reset();
  yahooState.reset();
  primeYahooModules();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getStockQuote", () => {
  it("fetches fresh data and caches it when nothing is cached", async () => {
    const result = await getStockQuote(" aapl ");

    expect(result.status).toBe("fresh");
    expect(result.symbol).toBe("AAPL");
    expect(typeof result.fetchedAt).toBe("number");
    expect(typeof result.nextRefreshAt).toBe("number");

    const data = result.data as { quote: { symbol: string; regularMarketPrice: number } };
    expect(data.quote.symbol).toBe("AAPL"); // relabelled to the requested ticker
    expect(data.quote.regularMarketPrice).toBe(123);
    expect(yahooState.lastCall("quote")?.args[0]).toBe("AAPL");
    expect(yahooState.calls).toHaveLength(6); // fetchAllModules: 5 modules + options

    const stored = JSON.parse(lastSetCall()!.value) as { symbol: string; data: unknown };
    expect(lastSetCall()?.key).toBe(CACHE_KEY);
    expect(lastSetCall()?.options).toEqual({ EX: config.cacheTtlSeconds });
    expect(stored.symbol).toBe("AAPL");
    expect(stored.data).toEqual(result.data);
  });

  it("serves a still-fresh cache record without calling Yahoo", async () => {
    seedRecord(CACHE_KEY, stockRecord("AAPL"));

    const result = await getStockQuote("AAPL");

    expect(result.status).toBe("cached");
    expect(result.data).toEqual({ quote: { symbol: "AAPL", regularMarketPrice: 100 } });
    expect(yahooState.calls).toHaveLength(0);
    expect(redisState.setCalls).toHaveLength(0);
  });

  it("refreshes a stale cache record and overwrites the cache", async () => {
    seedRecord(CACHE_KEY, stockRecord("AAPL", { nextRefreshAt: Date.now() - 1_000 }));

    const result = await getStockQuote("AAPL");

    expect(result.status).toBe("fresh");
    expect(yahooState.calls.length).toBeGreaterThan(0);
    expect(lastSetCall()?.key).toBe(CACHE_KEY);
  });

  it("falls back to the stale cache record when the refresh fails", async () => {
    const stale = stockRecord("AAPL", { nextRefreshAt: Date.now() - 1_000 });
    seedRecord(CACHE_KEY, stale);
    yahooState.setError("quote", new Error("upstream down"));

    const result = await getStockQuote("AAPL");

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("upstream down");
    expect(result.fetchedAt).toBe(stale.fetchedAt);
    expect(result.nextRefreshAt).toBe(stale.nextRefreshAt);
    expect(result.data).toEqual(stale.data);
    expect(redisState.setCalls).toHaveLength(0);
  });

  it("maps a fetch failure with no cache to an error result", async () => {
    yahooState.setError("quote", new Error("boom"));

    const result = await getStockQuote("AAPL");

    expect(result).toEqual({ symbol: "AAPL", status: "error", error: "boom" });
    expect(redisState.setCalls).toHaveLength(0);
  });

  it("uses the generic error message when a non-Error is thrown", async () => {
    yahooState.setError("quote", "nope");

    const result = await getStockQuote("AAPL");

    expect(result.status).toBe("error");
    expect(result.error).toBe("Failed to fetch stock data.");
  });

  it("treats a redis read failure as a cache miss and still serves fresh data", async () => {
    redisState.failGet = true;

    const result = await getStockQuote("AAPL");

    expect(result.status).toBe("fresh");
    expect(redisState.getCalls).toEqual([CACHE_KEY]);
  });

  it("treats a malformed cache entry as a cache miss", async () => {
    seedRaw(CACHE_KEY, "{definitely not json");

    const result = await getStockQuote("AAPL");

    expect(result.status).toBe("fresh");
  });

  it("still serves fresh data when the cache write fails (redis down)", async () => {
    redisState.failSet = true;

    const result = await getStockQuote("AAPL");

    expect(result.status).toBe("fresh");
    expect(result.data).toBeDefined();
  });

  it("fetches proxied tickers through their underlying and scales prices", async () => {
    yahooState.setResult("quote", { symbol: "VOO", regularMarketPrice: 500 });

    const result = await getStockQuote("87267d106");

    expect(yahooState.lastCall("quote")?.args[0]).toBe("VOO");
    const data = result.data as { proxyBy?: string; quote: { symbol: string; regularMarketPrice: number } };
    expect(data.proxyBy).toBe("VOO");
    expect(data.quote.symbol).toBe("87267D106");
    expect(data.quote.regularMarketPrice).toBeCloseTo(500 * 0.35811, 6);
    expect(lastSetCall()?.key).toBe("stock-api:stock:87267D106");
  });

  it("prices NAV-sourced funds from crawl4ai-api instead of the ratio proxy", async () => {
    installFetch(() => jsonResponse(FUND_BODY));

    const result = await getStockQuote("nhfsmkx98");

    expect(result.status).toBe("fresh");
    expect(result.symbol).toBe("NHFSMKX98");
    expect(fetchState.calls.map((call) => call.url)).toEqual([`${config.crawlerUrl}/fund/NHFSMKX98`]);
    expect(yahooState.calls).toHaveLength(0); // no VOO fetch — the proxy is not involved

    const data = result.data as { navSource?: string; fund?: Record<string, unknown>; quote: Record<string, unknown> };
    expect(data.navSource).toBe("crawl4ai");
    expect(data.fund).toMatchObject({ unit_value_asof: "2026-09-25", ytd_returns: 14.01 });
    expect(data.quote).toMatchObject({
      symbol: "NHFSMKX98",
      shortName: "NH Fidelity 500 Index Portfolio",
      regularMarketPrice: 79.1,
      regularMarketChange: 0.4,
      regularMarketChangePercent: 0.51,
      regularMarketPreviousClose: 79.1 - 0.4,
      regularMarketTime: "2026-09-25T20:00:00.000Z",
      marketState: "CLOSED",
    });
    expect(lastSetCall()?.key).toBe("stock-api:stock:NHFSMKX98");
  });

  it("triggers a cache-first NAV fetch when crawl4ai has never fetched the fund (404)", async () => {
    installFetch((_url, init) =>
      init?.method === "POST" ? jsonResponse(FUND_BODY) : jsonResponse({ detail: "Not Found" }, 404),
    );

    const result = await getStockQuote("NHFSMKX98");

    expect(result.status).toBe("fresh");
    expect(fetchState.calls.map((call) => [call.url, call.init?.method ?? "GET"])).toEqual([
      [`${config.crawlerUrl}/fund/NHFSMKX98`, "GET"],
      [`${config.crawlerUrl}/fund`, "POST"],
    ]);
    expect(JSON.parse(String(fetchState.calls[1]?.init?.body))).toEqual({ symbol: "NHFSMKX98" });
  });

  it("maps a NAV failure with no cache to an error result (never a ratio-proxy fallback)", async () => {
    installFetch(() => jsonResponse({ detail: "bad gateway" }, 502));

    const result = await getStockQuote("NHFSMKX98");

    expect(result).toEqual({ symbol: "NHFSMKX98", status: "error", error: "HTTP 502 from crawl4ai-api for NHFSMKX98" });
    expect(yahooState.calls).toHaveLength(0);
    expect(redisState.setCalls).toHaveLength(0);
  });

  it("serves the stale fund cache when the NAV refresh fails", async () => {
    const stale = stockRecord("NHFSMKX98", { nextRefreshAt: Date.now() - 1_000 });
    seedRecord("stock-api:stock:NHFSMKX98", stale);
    installFetch(() => {
      throw new Error("socket hang up");
    });

    const result = await getStockQuote("NHFSMKX98");

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("socket hang up");
    expect(result.data).toEqual(stale.data);
    expect(yahooState.calls).toHaveLength(0);
    expect(redisState.setCalls).toHaveLength(0);
  });

  it("serves a still-fresh fund cache record without calling crawl4ai", async () => {
    seedRecord("stock-api:stock:NHFSMKX98", stockRecord("NHFSMKX98"));
    installFetch(() => jsonResponse(FUND_BODY));

    const result = await getStockQuote("NHFSMKX98");

    expect(result.status).toBe("cached");
    expect(fetchState.calls).toHaveLength(0);
    expect(yahooState.calls).toHaveLength(0);
  });

  it("logs Yahoo schema validation details when a fetch still fails", async () => {
    const schemaError = Object.assign(new Error("Failed Yahoo Schema validation"), {
      errors: [{ path: "quote" }],
    });
    yahooState.setError("quote", schemaError);

    const result = await getStockQuote("AAPL");

    expect(result.status).toBe("error");
    expect(console.error).toHaveBeenCalledWith("[stock-api] Yahoo schema validation failed for AAPL", [
      { path: "quote" },
    ]);
  });

  it("logs the error object when a schema validation failure carries no details", async () => {
    const schemaError = new Error("Failed Yahoo Schema validation");
    yahooState.setError("quote", schemaError);

    await getStockQuote("AAPL");

    expect(console.error).toHaveBeenCalledWith("[stock-api] Yahoo schema validation failed for AAPL", schemaError);
  });

  it("does not log for unrelated error messages", async () => {
    yahooState.setError("quote", new Error("socket hang up"));

    await getStockQuote("AAPL");

    expect(console.error).not.toHaveBeenCalled();
  });

  it("ignores thrown non-Error objects in the validation logger", async () => {
    yahooState.setError("quote", { code: "UNEXPECTED" });

    const result = await getStockQuote("AAPL");

    expect(result.status).toBe("error");
    expect(result.error).toBe("Failed to fetch stock data.");
    expect(console.error).not.toHaveBeenCalled();
  });

  it("uses the generic stale message when a non-Error is thrown during refresh", async () => {
    seedRecord(CACHE_KEY, stockRecord("AAPL", { nextRefreshAt: Date.now() - 1_000 }));
    yahooState.setError("quote", "nope");

    const result = await getStockQuote("AAPL");

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("Refresh failed, using stale cache.");
  });
});

describe("getStockQuotes", () => {
  it("returns an empty list for an empty input", async () => {
    await expect(getStockQuotes([])).resolves.toEqual([]);
  });

  it("resolves every symbol from the cache in one mGet round trip", async () => {
    seedRecord("stock-api:stock:AAPL", stockRecord("AAPL"));
    seedRecord("stock-api:stock:MSFT", stockRecord("MSFT"));

    const results = await getStockQuotes(["aapl", "msft"]);

    expect(results.map((result) => [result.symbol, result.status])).toEqual([
      ["AAPL", "cached"],
      ["MSFT", "cached"],
    ]);
    expect(redisState.mGetCalls).toEqual([["stock-api:stock:AAPL", "stock-api:stock:MSFT"]]);
    expect(yahooState.calls).toHaveLength(0);
  });

  it("fetches only the symbols that are missing from the cache", async () => {
    seedRecord("stock-api:stock:AAPL", stockRecord("AAPL"));

    const results = await getStockQuotes(["AAPL", "MSFT"]);

    expect(results.map((result) => [result.symbol, result.status])).toEqual([
      ["AAPL", "cached"],
      ["MSFT", "fresh"],
    ]);
    expect(yahooState.callsFor("quote")).toHaveLength(1);
    expect(yahooState.lastCall("quote")?.args[0]).toBe("MSFT");
  });

  it("falls back to per-key gets when the client has no mGet", async () => {
    redisState.exposeMGet = false;
    seedRecord("stock-api:stock:AAPL", stockRecord("AAPL"));

    const results = await getStockQuotes(["AAPL", "MSFT"]);

    expect(results.map((result) => result.status)).toEqual(["cached", "fresh"]);
    expect(redisState.getCalls).toEqual(["stock-api:stock:AAPL", "stock-api:stock:MSFT"]);
    expect(redisState.mGetCalls).toHaveLength(0);
  });

  it("falls back to fetching everything when mGet fails", async () => {
    seedRecord("stock-api:stock:AAPL", stockRecord("AAPL"));
    redisState.failMGet = true;

    const results = await getStockQuotes(["AAPL", "MSFT"]);

    expect(results.map((result) => result.status)).toEqual(["fresh", "fresh"]);
    expect(yahooState.callsFor("quote")).toHaveLength(2);
  });
});
