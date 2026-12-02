import express from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("yahoo-finance2", () => import("./helpers/yahooFake"));
vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));

import { getHistory, isHistoryInterval, isHistoryRange } from "../src/services/historyService";
import { historyRouter } from "../src/routes/history";
import { requestApp } from "./helpers/probe";
import { lastSetCall, redisState, seedRecord } from "./helpers/redisFake";
import { yahooState } from "./helpers/yahooFake";

/** Real-shape fixture captured from a live yahoo-finance2 chart call (2026-09-27). */
const META_CHART = {
  meta: { symbol: "META", currency: "USD", dataGranularity: "1d" },
  quotes: [
    {
      date: new Date("2025-09-29T13:30:00.000Z"),
      open: 748.719970703125,
      high: 750.780029296875,
      low: 739.1500244140625,
      close: 743.4000244140625,
      volume: 9246800,
      adjclose: 740.8869018554688,
    },
    {
      date: new Date("2025-09-30T13:30:00.000Z"),
      open: 741.5,
      high: 745.5,
      low: 736.25,
      close: 738.10009765625,
      volume: 11534400,
    },
    {
      date: new Date("2025-10-01T13:30:00.000Z"),
      open: 737.5,
      high: 742,
      low: 730,
      close: null,
      volume: null,
    },
  ],
};

const AAPL_CHART = {
  meta: { symbol: "AAPL", currency: "USD", dataGranularity: "1d" },
  quotes: [
    {
      date: new Date("2025-09-29T13:30:00.000Z"),
      open: 254.1,
      high: 255.85,
      low: 253.11,
      close: 254.43,
      volume: 38203200,
    },
  ],
};

const CACHED_BARS = [
  {
    date: "2025-09-29T13:30:00.000Z",
    open: 748.719970703125,
    high: 750.780029296875,
    low: 739.1500244140625,
    close: 743.4000244140625,
    volume: 9246800,
  },
];

beforeEach(() => {
  yahooState.reset();
  redisState.reset();
});

describe("history guard functions", () => {
  it("accepts only the supported ranges and intervals", () => {
    expect(isHistoryRange("1mo")).toBe(true);
    expect(isHistoryRange("max")).toBe(true);
    expect(isHistoryRange("10y")).toBe(false);
    expect(isHistoryInterval("1d")).toBe(true);
    expect(isHistoryInterval("1mo")).toBe(true);
    expect(isHistoryInterval("5m")).toBe(false);
  });
});

describe("historyService", () => {
  it("maps chart quotes into OHLCV bars and requests the range window", async () => {
    yahooState.setResult("chart", META_CHART);

    const result = await getHistory("meta", "1y", "1d");

    const calls = yahooState.callsFor("chart");
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0]).toBe("META");
    const query = calls[0].args[1] as { period1: Date; interval: string };
    expect(query.interval).toBe("1d");
    expect(Math.abs(query.period1.getTime() - (Date.now() - 365 * 24 * 60 * 60 * 1000))).toBeLessThan(5_000);

    expect(result.symbol).toBe("META");
    expect(result.status).toBe("fresh");
    expect(result.history).toHaveLength(3);
    expect(result.history?.[0]).toEqual({
      date: "2025-09-29T13:30:00.000Z",
      open: 748.719970703125,
      high: 750.780029296875,
      low: 739.1500244140625,
      close: 743.4000244140625,
      volume: 9246800,
    });
    expect(result.history?.[2]).toEqual({
      date: "2025-10-01T13:30:00.000Z",
      open: 737.5,
      high: 742,
      low: 730,
      close: null,
      volume: null,
    });

    const cached = JSON.parse(redisState.data.get("stock-api:history:META:1y:1d") ?? "null");
    expect(cached?.data?.[0]?.close).toBe(743.4000244140625);
    expect(lastSetCall()?.options).toEqual({ EX: 86_400 });
  });

  it("serves the cached payload without hitting Yahoo while nextRefreshAt is in the future", async () => {
    seedRecord("stock-api:history:META:1y:1d", {
      symbol: "META",
      fetchedAt: 222,
      nextRefreshAt: Date.now() + 60_000,
      source: "yahoo-finance2",
      data: CACHED_BARS,
    });

    const result = await getHistory("META", "1y", "1d");

    expect(result.status).toBe("cached");
    expect(result.fetchedAt).toBe(222);
    expect(result.history).toHaveLength(1);
    expect(result.history?.[0].close).toBe(743.4000244140625);
    expect(yahooState.callsFor("chart")).toHaveLength(0);
  });

  it("caches per symbol + range + interval key", async () => {
    yahooState.setResult("chart", META_CHART);

    await getHistory("META", "1mo", "1d");
    await getHistory("META", "1y", "1wk");

    expect(redisState.data.has("stock-api:history:META:1mo:1d")).toBe(true);
    expect(redisState.data.has("stock-api:history:META:1y:1wk")).toBe(true);
    expect(yahooState.callsFor("chart")).toHaveLength(2);
  });

  it("falls back to stale cache when the refresh fails", async () => {
    seedRecord("stock-api:history:META:1y:1d", {
      symbol: "META",
      fetchedAt: 222,
      nextRefreshAt: Date.now() - 1_000,
      source: "yahoo-finance2",
      data: CACHED_BARS,
    });
    yahooState.setError("chart", new Error("No data found, symbol may be delisted"));

    const result = await getHistory("META", "1y", "1d");

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("No data found, symbol may be delisted");
    expect(result.history?.[0].close).toBe(743.4000244140625);
  });

  it("reports an error row when there is no cache and the upstream call fails", async () => {
    yahooState.setError("chart", new Error("No data found, symbol may be delisted"));

    const result = await getHistory("NOTAREALSYM123", "1y", "1d");

    expect(result.status).toBe("error");
    expect(result.error).toBe("No data found, symbol may be delisted");
    expect(result.history).toBeUndefined();
  });

  it("scales OHLC prices (not volume) and flags proxyBy for proxied tickers", async () => {
    yahooState.setResult("chart", META_CHART);

    const result = await getHistory("nhfsmkx98", "1y", "1d");

    expect(yahooState.lastCall("chart")?.args[0]).toBe("VOO");
    expect(result.symbol).toBe("NHFSMKX98");
    expect(result.proxyBy).toBe("VOO");
    expect(result.history?.[0].close).toBeCloseTo(743.4000244140625 * 0.1132, 6);
    expect(result.history?.[0].open).toBeCloseTo(748.719970703125 * 0.1132, 6);
    expect(result.history?.[0].volume).toBe(9246800);
  });
});

describe("GET /history", () => {
  const app = express();
  app.use("/history", historyRouter);
  /** express() carries `handle` at runtime; @types/express omits it, so satisfy the probe's structural type. */
  const probeApp = app as unknown as Parameters<typeof requestApp>[0];

  it("returns 400 when symbols is missing", async () => {
    const response = await requestApp(probeApp, { url: "/history" });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toContain("'symbols' is required");
    expect(yahooState.callsFor("chart")).toHaveLength(0);
  });

  it("returns 400 for an unsupported range", async () => {
    const response = await requestApp(probeApp, { url: "/history?symbols=META&range=10y" });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toBe(
      "Query parameter 'range' must be one of: 1mo, 3mo, 6mo, 1y, 2y, 5y, max.",
    );
    expect(yahooState.callsFor("chart")).toHaveLength(0);
  });

  it("returns 400 for an unsupported interval", async () => {
    const response = await requestApp(probeApp, { url: "/history?symbols=META&interval=5m" });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toBe(
      "Query parameter 'interval' must be one of: 1d, 1wk, 1mo.",
    );
    expect(yahooState.callsFor("chart")).toHaveLength(0);
  });

  it("defaults to range=1y and interval=1d", async () => {
    yahooState.setResult("chart", META_CHART);

    const response = await requestApp(probeApp, { url: "/history?symbols=META" });

    expect(response.status).toBe(200);
    const body = response.body as { count: number; results: Array<{ history: unknown[] }> };
    expect(body.count).toBe(1);
    expect(body.results[0].history).toHaveLength(3);

    const query = yahooState.lastCall("chart")?.args[1] as { period1: Date; interval: string };
    expect(query.interval).toBe("1d");
    expect(Math.abs(query.period1.getTime() - (Date.now() - 365 * 24 * 60 * 60 * 1000))).toBeLessThan(5_000);
  });

  it("returns OHLCV history for multiple symbols", async () => {
    yahooState.setResult("chart", (symbol: string) => (symbol === "META" ? META_CHART : AAPL_CHART));

    const response = await requestApp(probeApp, { url: "/history?symbols=META,AAPL&range=1y&interval=1d" });

    expect(response.status).toBe(200);
    const body = response.body as {
      count: number;
      results: Array<{ symbol: string; status: string; history?: Array<{ close: number | null }> }>;
    };
    expect(body.count).toBe(2);
    expect(body.results.map((result) => result.symbol)).toEqual(["META", "AAPL"]);
    expect(body.results[0].history).toHaveLength(3);
    expect(body.results[0].history?.[0].close).toBe(743.4000244140625);
    expect(body.results[1].history).toHaveLength(1);
    expect(body.results[1].history?.[0].close).toBe(254.43);
  });

  it("returns an error row (HTTP 200) when the upstream call fails", async () => {
    yahooState.setError("chart", new Error("No data found, symbol may be delisted"));

    const response = await requestApp(probeApp, { url: "/history?symbols=ZZZZQ&range=1y&interval=1d" });

    expect(response.status).toBe(200);
    const body = response.body as {
      count: number;
      results: Array<{ symbol: string; status: string; error?: string; history?: unknown[] }>;
    };
    expect(body.count).toBe(1);
    expect(body.results[0].status).toBe("error");
    expect(body.results[0].error).toBe("No data found, symbol may be delisted");
    expect(body.results[0].history).toBeUndefined();
  });
});
