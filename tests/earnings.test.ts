import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("yahoo-finance2", () => import("./helpers/yahooFake"));
vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));

import { getEarnings } from "../src/services/earningsService";
import { earningsRouter } from "../src/routes/earnings";
import { requestApp } from "./helpers/probe";
import { lastSetCall, redisState, seedRecord } from "./helpers/redisFake";
import { yahooState } from "./helpers/yahooFake";

/** Real-shape fixture captured from a live yahoo-finance2 quoteSummary call (2026-09-27). */
const META_QUOTE_SUMMARY = {
  calendarEvents: {
    maxAge: 1,
    earnings: {
      earningsDate: [new Date("2026-10-28T20:00:00.000Z")],
      earningsAverage: 6.73846,
      isEarningsDateEstimate: true,
    },
  },
  earnings: {
    maxAge: 86400,
    earningsChart: {
      quarterly: [
        { date: "1Q2026", actual: 10.44, estimate: 6.65872, reportedDate: 1777492860 },
        { date: "2Q2026", actual: 6.18, estimate: 7.22143, reportedDate: 1785355260 },
      ],
    },
  },
  earningsHistory: {
    history: [
      {
        epsActual: 1.05,
        epsEstimate: 6.70696,
        surprisePercent: -0.84339994,
        quarter: new Date("2025-09-30T00:00:00.000Z"),
        period: "-4q",
      },
      {
        epsActual: 8.88,
        epsEstimate: 8.22253,
        surprisePercent: 0.08,
        quarter: new Date("2025-12-31T00:00:00.000Z"),
        period: "-3q",
      },
      {
        epsActual: 10.44,
        epsEstimate: 6.65872,
        surprisePercent: 0.5679,
        quarter: new Date("2026-03-31T00:00:00.000Z"),
        period: "-2q",
      },
      {
        epsActual: 6.18,
        epsEstimate: 7.22143,
        surprisePercent: -0.1442,
        quarter: new Date("2026-06-30T00:00:00.000Z"),
        period: "-1q",
      },
    ],
    maxAge: 86400,
  },
  earningsTrend: {
    trend: [
      { period: "0q", growth: -0.0706, earningsEstimate: { avg: 6.40361 } },
      { period: "+1q", growth: -0.0614, earningsEstimate: { avg: 8.2675 } },
      { period: "+1y", growth: 0.1275, earningsEstimate: { avg: 34.03168 } },
    ],
  },
};

const AAPL_QUOTE_SUMMARY = {
  calendarEvents: {
    earnings: {
      earningsDate: [new Date("2026-11-01T20:00:00.000Z")],
      isEarningsDateEstimate: false,
    },
  },
  earningsHistory: { history: [] },
  earningsTrend: { trend: [] },
};

const CACHED_DATA = {
  earningsDate: ["2026-10-28T20:00:00.000Z"],
  isEarningsDateEstimate: true,
  earningsHistory: [],
  earningsTrend: [],
};

// The fixture is a real capture from 2026-09-27 and its earnings dates are fixed, so pin the clock to that day; on the real clock
// the fixture dates go stale and the service (correctly) rolls to the next quarter.
beforeEach(() => {
  yahooState.reset();
  redisState.reset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-27T12:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("earningsService", () => {
  it("maps quoteSummary modules into the earnings payload shape", async () => {
    yahooState.setResult("quoteSummary", META_QUOTE_SUMMARY);

    const result = await getEarnings("meta");

    const calls = yahooState.callsFor("quoteSummary");
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0]).toBe("META");
    expect(calls[0].args[1]).toEqual({
      modules: ["calendarEvents", "earnings", "earningsHistory", "earningsTrend"],
    });
    expect(result.symbol).toBe("META");
    expect(result.status).toBe("fresh");
    expect(result.earningsDate).toEqual(["2026-10-28T20:00:00.000Z"]);
    expect(result.isEarningsDateEstimate).toBe(true);
    expect(result.earningsHistory).toHaveLength(4);
    expect(result.earningsHistory?.[0]).toEqual({
      quarter: "Q3 2025",
      epsActual: 1.05,
      epsEstimate: 6.70696,
      surprisePercent: -0.84339994,
    });
    expect(result.earningsHistory?.[3]).toEqual({
      quarter: "Q2 2026",
      epsActual: 6.18,
      epsEstimate: 7.22143,
      surprisePercent: -0.1442,
    });
    expect(result.earningsTrend).toEqual([
      { period: "0q", growth: -0.0706, avg: 6.40361 },
      { period: "+1q", growth: -0.0614, avg: 8.2675 },
      { period: "+1y", growth: 0.1275, avg: 34.03168 },
    ]);

    const cached = JSON.parse(redisState.data.get("stock-api:earnings:META") ?? "null");
    expect(cached?.data?.earningsDate).toEqual(["2026-10-28T20:00:00.000Z"]);
    expect(lastSetCall()?.options).toEqual({ EX: 86_400 });
  });

  it("serves the cached payload without hitting Yahoo while nextRefreshAt is in the future", async () => {
    seedRecord("stock-api:earnings:META", {
      symbol: "META",
      fetchedAt: 111,
      nextRefreshAt: Date.now() + 60_000,
      source: "yahoo-finance2",
      data: CACHED_DATA,
    });

    const result = await getEarnings("META");

    expect(result.status).toBe("cached");
    expect(result.fetchedAt).toBe(111);
    expect(result.earningsDate).toEqual(["2026-10-28T20:00:00.000Z"]);
    expect(yahooState.callsFor("quoteSummary")).toHaveLength(0);
  });

  it("refreshes and replaces the cached record once nextRefreshAt has passed", async () => {
    seedRecord("stock-api:earnings:META", {
      symbol: "META",
      fetchedAt: 111,
      nextRefreshAt: Date.now() - 1_000,
      source: "yahoo-finance2",
      data: CACHED_DATA,
    });
    yahooState.setResult("quoteSummary", META_QUOTE_SUMMARY);

    const result = await getEarnings("META");

    expect(result.status).toBe("fresh");
    expect(result.fetchedAt).toBeGreaterThan(111);
    expect(result.earningsHistory).toHaveLength(4);
    expect(yahooState.callsFor("quoteSummary")).toHaveLength(1);
  });

  it("falls back to stale cache when the refresh fails", async () => {
    seedRecord("stock-api:earnings:META", {
      symbol: "META",
      fetchedAt: 111,
      nextRefreshAt: Date.now() - 1_000,
      source: "yahoo-finance2",
      data: CACHED_DATA,
    });
    yahooState.setError("quoteSummary", new Error("No fundamentals data found for symbol: META"));

    const result = await getEarnings("META");

    expect(result.status).toBe("stale_on_error");
    expect(result.error).toBe("No fundamentals data found for symbol: META");
    expect(result.earningsDate).toEqual(["2026-10-28T20:00:00.000Z"]);
  });

  it("reports an error row when there is no cache and the upstream call fails", async () => {
    yahooState.setError("quoteSummary", new Error("Quote not found for symbol: NOTAREALSYM123"));

    const result = await getEarnings("notarealsym123");

    expect(result.status).toBe("error");
    expect(result.error).toBe("Quote not found for symbol: NOTAREALSYM123");
    expect(result.earningsDate).toBeUndefined();
    expect(result.earningsHistory).toBeUndefined();
  });

  it("derives an estimated date from the last report date when calendarEvents is empty", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-27T12:00:00.000Z"));
    try {
      yahooState.setResult("quoteSummary", {
        calendarEvents: { maxAge: 1 },
        earnings: { earningsChart: { quarterly: [{ date: "2Q2026", reportedDate: 1785355260 }] } },
        earningsHistory: META_QUOTE_SUMMARY.earningsHistory,
        earningsTrend: META_QUOTE_SUMMARY.earningsTrend,
      });

      const result = await getEarnings("META");

      expect(result.earningsDate).toEqual(["2026-10-28T20:01:00.000Z"]);
      expect(result.isEarningsDateEstimate).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("derives from quarter end + reporting lag when no report date is known", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-27T12:00:00.000Z"));
    try {
      yahooState.setResult("quoteSummary", {
        calendarEvents: {},
        earnings: {},
        earningsHistory: META_QUOTE_SUMMARY.earningsHistory,
        earningsTrend: { trend: [] },
      });

      const result = await getEarnings("META");

      expect(result.earningsDate).toEqual(["2026-10-27T00:00:00.000Z"]);
      expect(result.isEarningsDateEstimate).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("scales EPS fields and flags proxyBy for proxied tickers", async () => {
    yahooState.setResult("quoteSummary", META_QUOTE_SUMMARY);

    const result = await getEarnings("nhfsmkx98");

    expect(yahooState.lastCall("quoteSummary")?.args[0]).toBe("VOO");
    expect(result.symbol).toBe("NHFSMKX98");
    expect(result.proxyBy).toBe("VOO");
    expect(result.earningsHistory?.[3].epsActual).toBeCloseTo(6.18 * 0.1132, 6);
    expect(result.earningsTrend?.[0].avg).toBeCloseTo(6.40361 * 0.1132, 6);
    expect(result.earningsHistory?.[3].surprisePercent).toBe(-0.1442);
  });
});

describe("GET /earnings", () => {
  const app = express();
  app.use("/earnings", earningsRouter);
  /** express() carries `handle` at runtime; @types/express omits it, so satisfy the probe's structural type. */
  const probeApp = app as unknown as Parameters<typeof requestApp>[0];

  it("returns 400 when symbols is missing", async () => {
    const response = await requestApp(probeApp, { url: "/earnings" });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toContain("'symbols' is required");
    expect(yahooState.callsFor("quoteSummary")).toHaveLength(0);
  });

  it("returns 400 with the offending symbols when a symbol is invalid", async () => {
    const response = await requestApp(probeApp, { url: "/earnings?symbols=ME%20TA,META" });

    expect(response.status).toBe(400);
    const body = response.body as { error: string; invalidSymbols: string[] };
    expect(body.error).toBe("Some symbols are invalid.");
    expect(body.invalidSymbols).toEqual(["ME TA"]);
    expect(yahooState.callsFor("quoteSummary")).toHaveLength(0);
  });

  it("returns mapped payloads for multiple symbols", async () => {
    yahooState.setResult("quoteSummary", (symbol: string) =>
      symbol === "META" ? META_QUOTE_SUMMARY : AAPL_QUOTE_SUMMARY,
    );

    const response = await requestApp(probeApp, { url: "/earnings?symbols=META,AAPL" });

    expect(response.status).toBe(200);
    const body = response.body as {
      count: number;
      results: Array<{
        symbol: string;
        status: string;
        earningsDate?: string[];
        isEarningsDateEstimate?: boolean;
        earningsHistory?: unknown[];
        earningsTrend?: unknown[];
      }>;
    };
    expect(body.count).toBe(2);
    expect(body.results.map((result) => result.symbol)).toEqual(["META", "AAPL"]);
    expect(body.results[0].status).toBe("fresh");
    expect(body.results[0].earningsDate).toEqual(["2026-10-28T20:00:00.000Z"]);
    expect(body.results[0].earningsHistory).toHaveLength(4);
    expect(body.results[0].earningsTrend).toHaveLength(3);
    expect(body.results[1].earningsDate).toEqual(["2026-11-01T20:00:00.000Z"]);
    expect(body.results[1].isEarningsDateEstimate).toBe(false);
    expect(body.results[1].earningsHistory).toEqual([]);
  });
});
