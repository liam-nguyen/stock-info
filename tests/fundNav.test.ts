import { afterEach, describe, expect, it, vi } from "vitest";

import { config } from "../src/config";
import { fetchFundNavQuote, hasFundNavSource } from "../src/lib/fundNav";
import { fetchState, installFetch, jsonResponse } from "./helpers/fetchFake";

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

const FUND_URL = `${config.crawlerUrl}/fund/NHFSMKX98`;

const originalCrawlerUrl = config.crawlerUrl;

afterEach(() => {
  vi.restoreAllMocks();
  config.crawlerUrl = originalCrawlerUrl;
});

describe("hasFundNavSource", () => {
  it("recognises NAV-sourced funds (case/whitespace-insensitive) and nothing else", () => {
    expect(hasFundNavSource("nhfsmkx98")).toBe(true);
    expect(hasFundNavSource(" NHFSMKX98 ")).toBe(true);
    expect(hasFundNavSource("AAPL")).toBe(false);
    expect(hasFundNavSource("87267D106")).toBe(false);
  });
});

describe("fetchFundNavQuote", () => {
  it("shapes the NAV into the Yahoo quote fields consumers read", async () => {
    installFetch((url) => {
      expect(url).toBe(FUND_URL);
      return jsonResponse(FUND_BODY);
    });

    const payload = (await fetchFundNavQuote("NHFSMKX98")) as {
      navSource: string;
      fund: Record<string, unknown>;
      quote: Record<string, unknown>;
    };

    expect(payload.navSource).toBe("crawl4ai");
    expect(payload.quote).toEqual({
      symbol: "NHFSMKX98",
      shortName: "NH Fidelity 500 Index Portfolio",
      longName: "NH Fidelity 500 Index Portfolio",
      currency: "USD",
      regularMarketPrice: 79.1,
      regularMarketChange: 0.4,
      regularMarketPreviousClose: 79.1 - 0.4,
      regularMarketChangePercent: 0.51,
      regularMarketTime: "2026-09-25T20:00:00.000Z",
      marketState: "CLOSED",
    });
    expect(payload.fund).toMatchObject({ unit_value_asof: "2026-09-25", ytd_returns: 14.01 });
  });

  it("omits change fields and the timestamp when the NAV payload lacks them (name falls back to the symbol)", async () => {
    installFetch(() =>
      jsonResponse({ ok: true, symbol: "NHFSMKX98", fund: { symbol: "NHFSMKX98", unit_value: 79.1 }, meta: {} }),
    );

    const payload = (await fetchFundNavQuote("NHFSMKX98")) as { quote: Record<string, unknown> };

    expect(payload.quote.regularMarketPrice).toBe(79.1);
    expect(payload.quote.shortName).toBe("NHFSMKX98");
    expect(payload.quote).not.toHaveProperty("regularMarketChange");
    expect(payload.quote).not.toHaveProperty("regularMarketPreviousClose");
    expect(payload.quote).not.toHaveProperty("regularMarketChangePercent");
    expect(payload.quote).not.toHaveProperty("regularMarketTime");
  });

  it("drops regularMarketTime when the as-of date is unparseable", async () => {
    installFetch(() =>
      jsonResponse({ ok: true, symbol: "NHFSMKX98", fund: { unit_value: 79.1, unit_value_asof: "not-a-date" } }),
    );

    const payload = (await fetchFundNavQuote("NHFSMKX98")) as { quote: Record<string, unknown> };

    expect(payload.quote).not.toHaveProperty("regularMarketTime");
  });

  it("triggers one cache-first fetch when the fund was never fetched (404 then POST)", async () => {
    installFetch((_url, init) =>
      init?.method === "POST" ? jsonResponse(FUND_BODY) : jsonResponse({ detail: "Not Found" }, 404),
    );

    const payload = (await fetchFundNavQuote("NHFSMKX98")) as { quote: { regularMarketPrice: number } };

    expect(payload.quote.regularMarketPrice).toBe(79.1);
    expect(fetchState.calls.map((call) => [call.url, call.init?.method ?? "GET"])).toEqual([
      [FUND_URL, "GET"],
      [`${config.crawlerUrl}/fund`, "POST"],
    ]);
    expect(JSON.parse(String(fetchState.calls[1].init?.body))).toEqual({ symbol: "NHFSMKX98" });
  });

  it("throws when the refresh-triggered fetch also 404s", async () => {
    installFetch(() => jsonResponse({ detail: "Not Found" }, 404));

    await expect(fetchFundNavQuote("NHFSMKX98")).rejects.toThrow("HTTP 404 from crawl4ai-api for NHFSMKX98");
    expect(fetchState.calls).toHaveLength(2); // GET + one POST retry, no loop
  });

  it("throws on an upstream failure (502)", async () => {
    installFetch(() => jsonResponse({ detail: "bad gateway" }, 502));

    await expect(fetchFundNavQuote("NHFSMKX98")).rejects.toThrow("HTTP 502 from crawl4ai-api for NHFSMKX98");
  });

  it("propagates network errors", async () => {
    installFetch(() => {
      throw new Error("connect ECONNREFUSED");
    });

    await expect(fetchFundNavQuote("NHFSMKX98")).rejects.toThrow("connect ECONNREFUSED");
  });

  it("rejects a 200 that is not a fund NAV payload", async () => {
    installFetch(() => jsonResponse({ ok: false, error: "nope" }));

    await expect(fetchFundNavQuote("NHFSMKX98")).rejects.toThrow(
      "Invalid fund NAV payload from crawl4ai-api for NHFSMKX98",
    );
  });

  it("tolerates a trailing slash on the configured base URL", async () => {
    config.crawlerUrl = "http://crawl4ai-api:8091/";
    installFetch((url) => {
      expect(url).toBe(FUND_URL);
      return jsonResponse(FUND_BODY);
    });

    await expect(fetchFundNavQuote("NHFSMKX98")).resolves.toBeDefined();
  });
});
