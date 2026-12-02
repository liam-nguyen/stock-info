import { describe, expect, it } from "vitest";

import { applyPriceProxyToYahooData, resolveFetchSymbol } from "../src/lib/symbolProxy";

describe("resolveFetchSymbol", () => {
  it("maps proxied tickers to their underlying with a ratio", () => {
    // NHFSMKX98 stays mapped here for /history, /earnings and /options; the quote path prices it
    // from the live NAV source instead (lib/fundNav.ts — see stockService/fundNav tests).
    expect(resolveFetchSymbol("nhfsmkx98")).toEqual({ fetchSymbol: "VOO", ratio: 0.1132 });
    expect(resolveFetchSymbol("87267d106")).toEqual({ fetchSymbol: "VOO", ratio: 0.35811 });
    expect(resolveFetchSymbol("87267d205")).toEqual({ fetchSymbol: "VIEIX", ratio: 1.07537 });
  });
  it("passes ordinary tickers through uppercased with ratio 1", () => {
    expect(resolveFetchSymbol(" aapl ")).toEqual({ fetchSymbol: "AAPL", ratio: 1 });
  });
});

describe("applyPriceProxyToYahooData", () => {
  it("scales price fields, leaves volume alone, relabels symbol", () => {
    const data = {
      quote: [{ regularMarketPrice: 100, regularMarketChange: 5, volume: 12345, symbol: "VOO" }],
    };
    const out = applyPriceProxyToYahooData(data, "NHFSMKX98", 0.1132, "voo") as {
      proxyBy: string;
      quote: Array<Record<string, unknown>>;
    };
    expect(out.proxyBy).toBe("VOO");
    expect(out.quote[0].regularMarketPrice).toBeCloseTo(11.32, 4);
    expect(out.quote[0].regularMarketChange).toBeCloseTo(0.566, 4);
    expect(out.quote[0].volume).toBe(12345);
    expect(out.quote[0].symbol).toBe("NHFSMKX98");
  });
  it("falls back to scaled post/pre/current when regular price is missing", () => {
    const data = { quote: { postMarketPrice: 10 } };
    const out = applyPriceProxyToYahooData(data, "87267D106", 0.1, "VOO") as {
      quote: Record<string, unknown>;
    };
    expect(out.quote.regularMarketPrice).toBeCloseTo(1, 6);
  });
  it("returns non-object payloads unchanged", () => {
    expect(applyPriceProxyToYahooData(null, "X", 0.5, "VOO")).toBeNull();
    expect(applyPriceProxyToYahooData("junk", "X", 0.5, "VOO")).toBe("junk");
  });

  it("parses string prices (including thousands separators) and skips unparseable ones", () => {
    const data = {
      quote: {
        regularMarketPrice: "1,234.5",
        regularMarketOpen: "   ",
        regularMarketDayHigh: "n/a",
        regularMarketDayLow: true,
        volume: "9,999",
      },
    };
    const out = applyPriceProxyToYahooData(data, "NHFSMKX98", 0.5, "VOO") as {
      quote: Record<string, unknown>;
    };
    expect(out.quote.regularMarketPrice).toBeCloseTo(617.25, 6);
    expect(out.quote.regularMarketOpen).toBe("   ");
    expect(out.quote.regularMarketDayHigh).toBe("n/a");
    expect(out.quote.regularMarketDayLow).toBe(true);
    expect(out.quote.volume).toBe("9,999"); // not a $/share field — untouched
  });

  it("prefers post, then pre, then current market price when regular price is unusable", () => {
    const pre = applyPriceProxyToYahooData(
      { quote: { regularMarketPrice: 0, preMarketPrice: 20 } },
      "NHFSMKX98",
      0.5,
      "VOO",
    ) as { quote: Record<string, unknown> };
    expect(pre.quote.regularMarketPrice).toBeCloseTo(10, 6);

    const current = applyPriceProxyToYahooData(
      { quote: { currentPrice: 8 } },
      "NHFSMKX98",
      0.5,
      "VOO",
    ) as { quote: Record<string, unknown> };
    expect(current.quote.regularMarketPrice).toBeCloseTo(4, 6);
  });

  it("keeps a scaled zero regularMarketPrice when no post/pre/current fallback exists", () => {
    const out = applyPriceProxyToYahooData(
      { quote: { regularMarketPrice: 0, volume: 5 } },
      "NHFSMKX98",
      0.5,
      "VOO",
    ) as { quote: Record<string, unknown> };
    expect(out.quote.regularMarketPrice).toBe(0);
  });

  it("scales only the first row of a quote array", () => {
    const out = applyPriceProxyToYahooData(
      { quote: [{ regularMarketPrice: 100 }, "junk", 42] },
      "NHFSMKX98",
      0.1,
      "VOO",
    ) as { quote: unknown[] };
    expect(out.quote[0]).toMatchObject({ regularMarketPrice: 10, symbol: "NHFSMKX98" });
    expect(out.quote[1]).toBe("junk");
    expect(out.quote[2]).toBe(42);
  });

  it("keeps an empty quote array and a non-object quote untouched (still tags proxyBy)", () => {
    const empty = applyPriceProxyToYahooData({ quote: [] }, "NHFSMKX98", 0.5, "VOO") as {
      proxyBy: string;
      quote: unknown[];
    };
    expect(empty.proxyBy).toBe("VOO");
    expect(empty.quote).toEqual([]);

    const scalar = applyPriceProxyToYahooData({ quote: "junk" }, "NHFSMKX98", 0.5, "VOO") as {
      proxyBy: string;
      quote: unknown;
    };
    expect(scalar.proxyBy).toBe("VOO");
    expect(scalar.quote).toBe("junk");
  });

  it("does not mutate the input payload", () => {
    const data = { quote: { regularMarketPrice: 100 } };
    applyPriceProxyToYahooData(data, "NHFSMKX98", 0.5, "VOO");
    expect(data.quote.regularMarketPrice).toBe(100);
  });
});
