import { describe, expect, it } from "vitest";

import {
  alignQuoteSymbol,
  asArray,
  asNumber,
  asRecord,
  finalizePayload,
  normalizeQuoteArray,
  parseCachedRecord,
  toTimestampMs,
} from "../src/lib/cacheBase";

describe("parseCachedRecord", () => {
  it("returns null for missing or empty raw values", () => {
    expect(parseCachedRecord(null)).toBeNull();
    expect(parseCachedRecord("")).toBeNull();
  });

  it("returns null for unparseable JSON", () => {
    expect(parseCachedRecord("{definitely not json")).toBeNull();
  });

  it("returns null for JSON that lacks the record shape", () => {
    expect(parseCachedRecord("null")).toBeNull();
    expect(parseCachedRecord("42")).toBeNull();
    expect(parseCachedRecord(JSON.stringify({ fetchedAt: 1, nextRefreshAt: 2 }))).toBeNull();
    expect(parseCachedRecord(JSON.stringify({ symbol: "AAPL", fetchedAt: "1", nextRefreshAt: 2 }))).toBeNull();
    expect(parseCachedRecord(JSON.stringify({ symbol: "AAPL", fetchedAt: 1, nextRefreshAt: "2" }))).toBeNull();
  });

  it("returns the typed record when symbol/fetchedAt/nextRefreshAt are present", () => {
    const record = { symbol: "AAPL", fetchedAt: 1, nextRefreshAt: 2, data: { ok: true } };

    expect(parseCachedRecord<typeof record>(JSON.stringify(record))).toEqual(record);
  });
});

describe("normalizeQuoteArray", () => {
  it("unwraps a one-element quote array into a single object", () => {
    const out = normalizeQuoteArray({ quote: [{ symbol: "AAPL", price: 1 }], other: true });

    expect(out).toEqual({ quote: { symbol: "AAPL", price: 1 }, other: true });
  });

  it("passes through values that are not a non-empty object quote array", () => {
    expect(normalizeQuoteArray(null)).toBeNull();
    expect(normalizeQuoteArray("junk")).toBe("junk");
    expect(normalizeQuoteArray([])).toEqual([]);
    expect(normalizeQuoteArray({ quote: [] })).toEqual({ quote: [] });
    expect(normalizeQuoteArray({ quote: [null] })).toEqual({ quote: [null] });
    expect(normalizeQuoteArray({ quote: ["x"] })).toEqual({ quote: ["x"] });
    expect(normalizeQuoteArray({ quote: { symbol: "AAPL" } })).toEqual({ quote: { symbol: "AAPL" } });
    expect(normalizeQuoteArray({ noQuote: true })).toEqual({ noQuote: true });
  });
});

describe("alignQuoteSymbol", () => {
  it("relabels the quote symbol to the requested ticker", () => {
    const out = alignQuoteSymbol({ quote: { symbol: "VOO", price: 1 } }, "AAPL");

    expect(out).toEqual({ quote: { symbol: "AAPL", price: 1 } });
  });

  it("leaves payloads without a single object quote untouched", () => {
    expect(alignQuoteSymbol(null, "AAPL")).toBeNull();
    expect(alignQuoteSymbol("junk", "AAPL")).toBe("junk");
    expect(alignQuoteSymbol([], "AAPL")).toEqual([]);
    expect(alignQuoteSymbol({}, "AAPL")).toEqual({});
    expect(alignQuoteSymbol({ quote: null }, "AAPL")).toEqual({ quote: null });
    expect(alignQuoteSymbol({ quote: [] }, "AAPL")).toEqual({ quote: [] });
  });
});

describe("finalizePayload", () => {
  it("normalizes a one-element array then aligns the symbol", () => {
    const out = finalizePayload({ quote: [{ symbol: "VOO", regularMarketPrice: 100 }] }, "NHFSMKX98");

    expect(out).toEqual({ quote: { symbol: "NHFSMKX98", regularMarketPrice: 100 } });
  });
});

describe("yahoo shape helpers", () => {
  it("asRecord narrows plain objects only", () => {
    expect(asRecord({ a: 1 })).toEqual({ a: 1 });
    expect(asRecord(null)).toBeUndefined();
    expect(asRecord([1])).toBeUndefined();
    expect(asRecord("x")).toBeUndefined();
    expect(asRecord(42)).toBeUndefined();
  });

  it("asArray passes arrays through and yields [] otherwise", () => {
    expect(asArray([1, 2])).toEqual([1, 2]);
    expect(asArray(undefined)).toEqual([]);
    expect(asArray({ length: 1 })).toEqual([]);
    expect(asArray("ab")).toEqual([]);
  });

  it("asNumber keeps finite numbers only", () => {
    expect(asNumber(1.5)).toBe(1.5);
    expect(asNumber(Number.NaN)).toBeNull();
    expect(asNumber(Number.POSITIVE_INFINITY)).toBeNull();
    expect(asNumber("1.5")).toBeNull();
    expect(asNumber(undefined)).toBeNull();
  });

  it("toTimestampMs accepts Date, ISO strings and epoch seconds/ms", () => {
    expect(toTimestampMs(new Date("2026-10-28T20:00:00.000Z"))).toBe(1793217600000);
    expect(toTimestampMs("2026-10-28T20:00:00.000Z")).toBe(1793217600000);
    expect(toTimestampMs(1785355260)).toBe(1785355260000);
    expect(toTimestampMs(1793217600000)).toBe(1793217600000);
    expect(toTimestampMs("not a date")).toBeNull();
    expect(toTimestampMs(new Date("invalid"))).toBeNull();
    expect(toTimestampMs(undefined)).toBeNull();
  });
});
