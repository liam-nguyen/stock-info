import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { config } from "../src/config";
import { lastSetCall, redisState, seedRaw, seedRecord } from "./helpers/redisFake";
import { yahooState } from "./helpers/yahooFake";

vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));
vi.mock("yahoo-finance2", () => import("./helpers/yahooFake"));

import { getOptionContractQuote, getOptionsChain } from "../src/services/optionsService";

const CHAIN_KEY = "stock-api:options:AAPL";
const CONTRACT_KEY = "stock-api:options:quote:AAPL260116C00150000";

const chainPayload = { quote: { symbol: "AAPL", regularMarketPrice: 1 }, options: [{ strike: 400 }] };

function chainRecord(overrides: { fetchedAt?: number; nextRefreshAt?: number; data?: unknown } = {}) {
  return {
    symbol: "AAPL",
    fetchedAt: overrides.fetchedAt ?? Date.now() - 5_000,
    nextRefreshAt: overrides.nextRefreshAt ?? Date.now() + 60_000,
    source: "yahoo-finance2",
    data: overrides.data ?? chainPayload,
  };
}

function contractRecord(overrides: { fetchedAt?: number; nextRefreshAt?: number; data?: unknown } = {}) {
  return {
    symbol: "AAPL260116C00150000",
    fetchedAt: overrides.fetchedAt ?? Date.now() - 5_000,
    nextRefreshAt: overrides.nextRefreshAt ?? Date.now() + 60_000,
    source: "yahoo-finance2",
    data: overrides.data ?? { symbol: "AAPL260116C00150000", regularMarketPrice: 2 },
  };
}

beforeEach(() => {
  redisState.reset();
  yahooState.reset();
  yahooState.setResult("options", chainPayload);
  yahooState.setResult("quote", { symbol: "AAPL260116C00150000", regularMarketPrice: 2 });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getOptionsChain", () => {
  it("fetches fresh, finalizes the payload and caches it with the options TTL", async () => {
    const result = await getOptionsChain(" aapl ");

    expect(result.status).toBe("fresh");
    expect(result.symbol).toBe("AAPL");
    expect(result.data).toEqual(chainPayload);
    expect(yahooState.lastCall("options")?.args[0]).toBe("AAPL");
    expect(yahooState.lastCall("options")?.args[1]).toBeUndefined();
    expect(lastSetCall()?.key).toBe(CHAIN_KEY);
    expect(lastSetCall()?.options).toEqual({ EX: config.optionsCacheTtlSeconds });
  });

  it("keys the cache by expiration day and passes the date to Yahoo", async () => {
    const result = await getOptionsChain("AAPL", { date: "2026-01-16" });

    expect(result.status).toBe("fresh");
    expect(lastSetCall()?.key).toBe(`${CHAIN_KEY}:2026-01-16`);
    expect(yahooState.lastCall("options")?.args[1]).toEqual({ date: "2026-01-16" });
  });

  it("serves a fresh cache record without calling Yahoo", async () => {
    seedRecord(CHAIN_KEY, chainRecord());

    const result = await getOptionsChain("AAPL");

    expect(result.status).toBe("cached");
    expect(result.data).toEqual(chainPayload);
    expect(yahooState.calls).toHaveLength(0);
    expect(redisState.setCalls).toHaveLength(0);
  });

  it("refreshes a stale cache record", async () => {
    seedRecord(CHAIN_KEY, chainRecord({ nextRefreshAt: Date.now() - 1_000 }));

    const result = await getOptionsChain("AAPL");

    expect(result.status).toBe("fresh");
    expect(yahooState.callsFor("options")).toHaveLength(1);
    expect(lastSetCall()?.key).toBe(CHAIN_KEY);
  });

  it("serves the stale cache record when the refresh fails", async () => {
    const stale = chainRecord({ nextRefreshAt: Date.now() - 1_000 });
    seedRecord(CHAIN_KEY, stale);
    yahooState.setError("options", new Error("chain unavailable"));

    const result = await getOptionsChain("AAPL");

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("chain unavailable");
    expect(result.fetchedAt).toBe(stale.fetchedAt);
    expect(result.data).toEqual(chainPayload);
  });

  it("maps a fetch failure with no cache to an error result", async () => {
    yahooState.setError("options", new Error("chain unavailable"));

    const result = await getOptionsChain("AAPL");

    expect(result).toEqual({ symbol: "AAPL", status: "error", error: "chain unavailable" });
    expect(redisState.setCalls).toHaveLength(0);
  });

  it("uses the generic error message when a non-Error is thrown", async () => {
    yahooState.setError("options", "nope");

    const result = await getOptionsChain("AAPL");

    expect(result.status).toBe("error");
    expect(result.error).toBe("Failed to fetch options chain.");
  });

  it("treats redis read failures and malformed entries as a cache miss", async () => {
    redisState.failGet = true;
    expect((await getOptionsChain("AAPL")).status).toBe("fresh");

    redisState.reset();
    seedRaw(CHAIN_KEY, "{broken json");
    expect((await getOptionsChain("AAPL")).status).toBe("fresh");
  });

  it("still serves fresh data when the cache write fails (redis down)", async () => {
    redisState.failSet = true;

    const result = await getOptionsChain("AAPL");

    expect(result.status).toBe("fresh");
    expect(result.data).toEqual(chainPayload);
  });

  it("fetches proxied underlyings through their ETF and scales quote prices", async () => {
    yahooState.setResult("options", {
      quote: { symbol: "VOO", regularMarketPrice: 500 },
      options: [{ strike: 400 }],
    });

    const result = await getOptionsChain("nhfsmkx98");

    expect(yahooState.lastCall("options")?.args[0]).toBe("VOO");
    expect(result.proxyBy).toBe("VOO");
    const data = result.data as { quote: { symbol: string; regularMarketPrice: number } };
    expect(data.quote.symbol).toBe("NHFSMKX98");
    expect(data.quote.regularMarketPrice).toBeCloseTo(500 * 0.1132, 6);
    expect(lastSetCall()?.key).toBe("stock-api:options:NHFSMKX98");
  });

  it("does not tag direct (non-proxied) chains with proxyBy", async () => {
    const result = await getOptionsChain("AAPL");

    expect("proxyBy" in result).toBe(false);
  });

  it("logs Yahoo schema validation details when a fetch still fails", async () => {
    const schemaError = Object.assign(new Error("Failed Yahoo Schema validation"), { errors: [{ path: "options" }] });
    yahooState.setError("options", schemaError);

    const result = await getOptionsChain("AAPL");

    expect(result.status).toBe("error");
    expect(console.error).toHaveBeenCalledWith("[stock-api] Yahoo schema validation failed for AAPL", [
      { path: "options" },
    ]);
  });
});

describe("getOptionContractQuote", () => {
  it("fetches a fresh contract quote, unwrapping an array payload, and caches it", async () => {
    yahooState.setResult("quote", [{ symbol: "AAPL260116C00150000", regularMarketPrice: 2 }]);

    const result = await getOptionContractQuote(" aapl260116c00150000 ");

    expect(result.status).toBe("fresh");
    expect(result.symbol).toBe("AAPL260116C00150000");
    expect(result.data).toEqual({ symbol: "AAPL260116C00150000", regularMarketPrice: 2 });
    expect(yahooState.lastCall("quote")?.args[0]).toBe("AAPL260116C00150000");
    expect(lastSetCall()?.key).toBe(CONTRACT_KEY);
    expect(lastSetCall()?.options).toEqual({ EX: config.optionsCacheTtlSeconds });
  });

  it("serves a fresh cached contract without calling Yahoo", async () => {
    seedRecord(CONTRACT_KEY, contractRecord());

    const result = await getOptionContractQuote("AAPL260116C00150000");

    expect(result.status).toBe("cached");
    expect(yahooState.calls).toHaveLength(0);
  });

  it("refreshes a stale contract and falls back to it when the refresh fails", async () => {
    seedRecord(CONTRACT_KEY, contractRecord({ nextRefreshAt: Date.now() - 1_000 }));

    expect((await getOptionContractQuote("AAPL260116C00150000")).status).toBe("fresh");

    redisState.reset();
    const stale = contractRecord({ nextRefreshAt: Date.now() - 1_000 });
    seedRecord(CONTRACT_KEY, stale);
    yahooState.setError("quote", new Error("quote unavailable"));

    const result = await getOptionContractQuote("AAPL260116C00150000");

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("quote unavailable");
    expect(result.data).toEqual(stale.data);
  });

  it("maps a fetch failure with no cache to an error result", async () => {
    yahooState.setError("quote", new Error("quote unavailable"));
    expect(await getOptionContractQuote("AAPL260116C00150000")).toEqual({
      symbol: "AAPL260116C00150000",
      status: "error",
      error: "quote unavailable",
    });

    yahooState.setError("quote", "nope");
    const generic = await getOptionContractQuote("AAPL260116C00150000");
    expect(generic.error).toBe("Failed to fetch option quote.");
  });

  it("treats a redis read failure as a cache miss", async () => {
    redisState.failGet = true;

    expect((await getOptionContractQuote("AAPL260116C00150000")).status).toBe("fresh");
  });

  it("still serves fresh data when the cache write fails (redis down)", async () => {
    redisState.failSet = true;

    const result = await getOptionContractQuote("AAPL260116C00150000");

    expect(result.status).toBe("fresh");
    expect(result.data).toBeDefined();
  });

  it("uses the generic stale message when a non-Error is thrown during refresh", async () => {
    seedRecord(CONTRACT_KEY, contractRecord({ nextRefreshAt: Date.now() - 1_000 }));
    yahooState.setError("quote", "nope");

    const result = await getOptionContractQuote("AAPL260116C00150000");

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("Refresh failed, using stale cache.");
  });
});

describe("optionsService failure logging and proxy edge cases", () => {
  it("logs the error object when a schema validation failure carries no details", async () => {
    const schemaError = new Error("Failed Yahoo Schema validation");
    yahooState.setError("options", schemaError);

    await getOptionsChain("AAPL");

    expect(console.error).toHaveBeenCalledWith("[stock-api] Yahoo schema validation failed for AAPL", schemaError);
  });

  it("ignores thrown non-Error objects and unrelated errors in the validation logger", async () => {
    yahooState.setError("options", { code: "UNEXPECTED" });

    const result = await getOptionsChain("AAPL");

    expect(result.status).toBe("error");
    expect(result.error).toBe("Failed to fetch options chain.");
    expect(console.error).not.toHaveBeenCalled();
  });

  it("uses the generic stale message when a non-Error is thrown during refresh", async () => {
    seedRecord(CHAIN_KEY, chainRecord({ nextRefreshAt: Date.now() - 1_000 }));
    yahooState.setError("options", "nope");

    const result = await getOptionsChain("AAPL");

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("Refresh failed, using stale cache.");
  });

  it("tags a refreshed proxied chain with proxyBy", async () => {
    seedRecord("stock-api:options:NHFSMKX98", {
      ...chainRecord({ nextRefreshAt: Date.now() - 1_000 }),
      symbol: "NHFSMKX98",
    });
    yahooState.setResult("options", {
      quote: { symbol: "VOO", regularMarketPrice: 500 },
      options: [{ strike: 400 }],
    });

    const result = await getOptionsChain("NHFSMKX98");

    expect(result.status).toBe("fresh");
    expect(result.proxyBy).toBe("VOO");
  });
});
