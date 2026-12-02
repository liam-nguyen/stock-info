import { describe, expect, it } from "vitest";

import { parseFields, projectFields, projectResultItems } from "../src/lib/fields";

describe("parseFields", () => {
  it("splits, trims, drops empties", () => {
    expect(parseFields("a.b, c.d ,, e")).toEqual(["a.b", "c.d", "e"]);
  });
  it("returns [] for non-strings and blanks", () => {
    expect(parseFields(undefined)).toEqual([]);
    expect(parseFields("")).toEqual([]);
    expect(parseFields("   ")).toEqual([]);
  });
});

describe("projectFields", () => {
  it("preserves nesting for projected paths", () => {
    const data = { quote: { regularMarketPrice: 1, volume: 2 }, name: "X" };
    const out = projectFields(data, ["quote.regularMarketPrice", "name"]);
    expect(out.data).toEqual({ quote: { regularMarketPrice: 1 }, name: "X" });
    expect(out.missing).toEqual([]);
  });
  it("reports missing paths instead of inventing nulls", () => {
    const out = projectFields({ a: 1 }, ["missing.path", "a"]);
    expect(out.data).toEqual({ a: 1 });
    expect(out.missing).toEqual(["missing.path"]);
  });
  it("merges sibling paths under one parent without clobbering the first", () => {
    const out = projectFields({ quote: { price: 1, volume: 2 } }, ["quote.price", "quote.volume"]);
    expect(out.data).toEqual({ quote: { price: 1, volume: 2 } });
  });
  it("treats scalar and null intermediates as missing", () => {
    expect(projectFields({ a: 1 }, ["a.b"]).missing).toEqual(["a.b"]);
    expect(projectFields({ a: null }, ["a.b"]).missing).toEqual(["a.b"]);
    expect(projectFields({ a: { b: undefined } }, ["a.b"]).missing).toEqual(["a.b"]);
  });
  it("treats a non-object payload as having no paths", () => {
    const out = projectFields(42, ["a"]);
    expect(out.data).toEqual({});
    expect(out.missing).toEqual(["a"]);
  });
});

describe("projectResultItems", () => {
  it("projects every item that carries data and unions missing paths (sorted)", () => {
    const items = [
      { symbol: "AAPL", status: "fresh", data: { quote: { price: 1 }, name: "Apple" } },
      { symbol: "MSFT", status: "fresh", data: { quote: { price: 2 } } },
    ];

    const out = projectResultItems(items, ["quote.price", "name"]);

    expect(out.items).toEqual([
      { symbol: "AAPL", status: "fresh", data: { quote: { price: 1 }, name: "Apple" } },
      { symbol: "MSFT", status: "fresh", data: { quote: { price: 2 } } },
    ]);
    expect(out.missing).toEqual(["name"]);
  });

  it("sorts and de-duplicates missing paths across items", () => {
    const out = projectResultItems(
      [{ data: { b: 1 } }, { data: { a: 1 } }],
      ["missing.z", "missing.a", "missing.z"],
    );

    expect(out.missing).toEqual(["missing.a", "missing.z"]);
  });

  it("passes through items without data (fetch errors keep their error signal)", () => {
    const items: { symbol: string; status: string; error: string; data?: unknown }[] = [
      { symbol: "AAPL", status: "error", error: "upstream down" },
    ];

    const out = projectResultItems(items, ["quote.price"]);

    expect(out.items).toEqual(items);
    expect(out.missing).toEqual([]);
  });
});
