import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { yahooState } from "./helpers/yahooFake";

vi.mock("yahoo-finance2", () => import("./helpers/yahooFake"));

import { YahooFinanceService } from "../src/services/YahooFinanceService";

/** yahoo-finance2 is always called with schema validation disabled (Yahoo JSON drifts). */
const SKIP_SCHEMA = { validateResult: false };

const service = new YahooFinanceService();

beforeEach(() => {
  yahooState.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("YahooFinanceService", () => {
  it("quotes a symbol with schema validation disabled", async () => {
    yahooState.setResult("quote", { symbol: "AAPL", regularMarketPrice: 123 });

    await expect(service.quote("AAPL")).resolves.toEqual({ symbol: "AAPL", regularMarketPrice: 123 });
    expect(yahooState.lastCall("quote")?.args).toEqual(["AAPL", undefined, SKIP_SCHEMA]);
  });

  it("passes the expected arguments for insights, quoteSummary and recommendations", async () => {
    await service.insights("AAPL");
    expect(yahooState.lastCall("insights")?.args).toEqual(["AAPL", undefined, SKIP_SCHEMA]);

    await service.quoteSummary("AAPL");
    expect(yahooState.lastCall("quoteSummary")?.args).toEqual(["AAPL", { modules: "all" }, SKIP_SCHEMA]);

    await service.recommendationsBySymbol("AAPL");
    expect(yahooState.lastCall("recommendationsBySymbol")?.args).toEqual(["AAPL", undefined, SKIP_SCHEMA]);
  });

  it("requests one year of quarterly financials", async () => {
    const before = Date.now() - 365 * 24 * 60 * 60 * 1000;

    await service.fundamentalsTimeSeries("AAPL");

    const after = Date.now() - 365 * 24 * 60 * 60 * 1000;
    const args = yahooState.lastCall("fundamentalsTimeSeries")?.args ?? [];
    const query = args[1] as { module: string; period1: number; type: string };

    expect(args[0]).toBe("AAPL");
    expect(query.module).toBe("financials");
    expect(query.type).toBe("quarterly");
    expect(query.period1).toBeGreaterThanOrEqual(before);
    expect(query.period1).toBeLessThanOrEqual(after);
    expect(args[2]).toEqual(SKIP_SCHEMA);
  });

  it("passes an expiration date through to the options call only when provided", async () => {
    await service.options("AAPL");
    expect(yahooState.lastCall("options")?.args).toEqual(["AAPL", undefined, SKIP_SCHEMA]);

    await service.options("AAPL", { date: "2026-01-16" });
    expect(yahooState.lastCall("options")?.args).toEqual(["AAPL", { date: "2026-01-16" }, SKIP_SCHEMA]);
  });

  it("fetches every module and includes a non-empty option chain", async () => {
    yahooState.setResult("quote", { quote: true });
    yahooState.setResult("insights", { insights: true });
    yahooState.setResult("quoteSummary", { summary: true });
    yahooState.setResult("recommendationsBySymbol", { recs: true });
    yahooState.setResult("fundamentalsTimeSeries", [{ period: "Q" }]);
    yahooState.setResult("options", { options: [{ strike: 400 }] });

    const out = await service.fetchAllModules("AAPL");

    expect(out).toEqual({
      quote: { quote: true },
      insights: { insights: true },
      quoteSummary: { summary: true },
      recommendationsBySymbol: { recs: true },
      fundamentalsTimeSeries: [{ period: "Q" }],
      optionChain: { options: [{ strike: 400 }] },
    });
    expect(yahooState.calls).toHaveLength(6);
    expect(yahooState.calls.map((call) => call.method).sort()).toEqual(
      [
        "fundamentalsTimeSeries",
        "insights",
        "options",
        "quote",
        "quoteSummary",
        "recommendationsBySymbol",
      ].sort(),
    );
  });

  it("accepts a non-empty expirationDates payload as an option chain", async () => {
    yahooState.setResult("options", { expirationDates: ["2026-01-16"] });

    const out = await service.fetchAllModules("AAPL");

    expect(out.optionChain).toEqual({ expirationDates: ["2026-01-16"] });
  });

  it("omits the option chain when the options payload is empty or malformed", async () => {
    const emptyPayloads: unknown[] = [
      null,
      42,
      [{ options: [{ strike: 1 }] }],
      { options: "junk" },
      { options: [] },
      { expirationDates: [] },
      {},
    ];

    for (const payload of emptyPayloads) {
      yahooState.reset();
      yahooState.setResult("options", payload);

      const out = await service.fetchAllModules("AAPL");

      expect("optionChain" in out).toBe(false);
    }
  });

  it("omits the option chain when the options call fails, keeping the other modules", async () => {
    yahooState.setError("options", new Error("options unavailable"));

    const out = await service.fetchAllModules("AAPL");

    expect("optionChain" in out).toBe(false);
    expect(out.quote).toEqual({ stub: "quote" });
    expect(out.fundamentalsTimeSeries).toEqual({ stub: "fundamentalsTimeSeries" });
  });

  it("propagates failures of required modules", async () => {
    yahooState.setError("quoteSummary", new Error("schema drift"));

    await expect(service.fetchAllModules("AAPL")).rejects.toThrow("schema drift");
  });

  it("requests a specific quoteSummary module set when provided", async () => {
    await service.quoteSummary("AAPL", ["calendarEvents", "earnings", "earningsHistory", "earningsTrend"]);

    expect(yahooState.lastCall("quoteSummary")?.args).toEqual([
      "AAPL",
      { modules: ["calendarEvents", "earnings", "earningsHistory", "earningsTrend"] },
      SKIP_SCHEMA,
    ]);
  });

  it("charts a symbol with the given period1/interval and schema validation disabled", async () => {
    const period1 = new Date("2025-09-27T00:00:00.000Z");

    await service.chart("AAPL", { period1, interval: "1wk" });

    expect(yahooState.lastCall("chart")?.args).toEqual(["AAPL", { period1, interval: "1wk" }, SKIP_SCHEMA]);
  });
});
