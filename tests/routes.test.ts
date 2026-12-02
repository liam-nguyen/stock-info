import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installFetch, textResponse } from "./helpers/fetchFake";
import { requestApp } from "./helpers/probe";
import { redisState } from "./helpers/redisFake";
import { yahooState } from "./helpers/yahooFake";

vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));
vi.mock("yahoo-finance2", () => import("./helpers/yahooFake"));

/** Opt-in failure injection: a route's service throws, so the handler hits `next(error)`. */
const control = vi.hoisted(() => ({ throwIn: new Set<string>() }));

function rejectWhen(route: string, error: Error): Promise<never> | undefined {
  return control.throwIn.has(route) ? Promise.reject(error) : undefined;
}

vi.mock("../src/services/stockService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/stockService")>();
  return {
    ...actual,
    getStockQuotes: (symbols: string[]) => rejectWhen("stocks", new Error("stocks route boom")) ?? actual.getStockQuotes(symbols),
  };
});

vi.mock("../src/services/optionsService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/optionsService")>();
  return {
    ...actual,
    getOptionsChain: (symbol: string, query?: { date?: string }) =>
      rejectWhen("options", new Error("options route boom")) ?? actual.getOptionsChain(symbol, query),
    getOptionContractQuote: (occ: string) =>
      rejectWhen("contract", new Error("contract route boom")) ?? actual.getOptionContractQuote(occ),
  };
});

vi.mock("../src/services/ratesService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/ratesService")>();
  return {
    ...actual,
    getRates: () => rejectWhen("rates", new Error("rates route boom")) ?? actual.getRates(),
  };
});

vi.mock("../src/services/bullionService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/bullionService")>();
  return {
    ...actual,
    getBullionQuotes: (symbols: string[]) =>
      rejectWhen("bullions", new Error("bullions route boom")) ?? actual.getBullionQuotes(symbols),
  };
});

import { createApp } from "../src/app";

const app = createApp();

const TREASURY_CSV = [
  'Date,"1 Mo","2 Mo","3 Mo","6 Mo","1 Yr","2 Yr","3 Yr","5 Yr","7 Yr","10 Yr","20 Yr","30 Yr"',
  "09/25/2026,4.10,4.15,4.20,4.30,4.40,4.45,4.50,4.60,4.70,4.80,4.90,5.00",
].join("\n");

/** Chain fixture: rows whose expiration falls on 2026-01-16 (four shapes) and rows that do not. */
const CHAIN_FIXTURE = {
  options: [
    { expirationDate: "2026-01-16T00:00:00.000Z", strike: 1 },
    { expirationDate: "2026-02-20T00:00:00.000Z", strike: 2 },
    { expiration: "Jan 16, 2026", strike: 3 },
    { expiration: 1_768_521_600_000, strike: 4 },
    { expiration: new Date("2026-01-16T00:00:00Z"), strike: 5 },
    { expiration: "not a date", strike: 6 },
    { expiration: new Date("invalid"), strike: 7 },
    { expiration: true, strike: 8 },
    { expiration: null, strike: 9 },
    null,
    "junk",
  ],
};

function primeStockModules() {
  yahooState.setResult("quote", { symbol: "AAPL", regularMarketPrice: 100 });
  yahooState.setResult("insights", { insights: true });
  yahooState.setResult("quoteSummary", { summary: true });
  yahooState.setResult("recommendationsBySymbol", { recs: true });
  yahooState.setResult("fundamentalsTimeSeries", [{ period: "Q" }]);
}

function installUpstreamFetch(): void {
  installFetch((url) => {
    if (url.includes("home.treasury.gov")) {
      return textResponse(TREASURY_CSV);
    }
    if (url.includes("bankrate.com")) {
      return textResponse("<div>30-Year Fixed</div><div>6.31%</div>");
    }
    if (url.includes("gold-api.com")) {
      return new Response(JSON.stringify({ price: 2400.5 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch URL in test: ${url}`);
  });
}

beforeEach(() => {
  redisState.reset();
  yahooState.reset();
  control.throwIn.clear();
  primeStockModules();
  yahooState.setResult("options", CHAIN_FIXTURE);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /stocks", () => {
  it("rejects a request without symbols", async () => {
    const { status, body } = await requestApp(app, { url: "/stocks" });

    expect(status).toBe(400);
    expect(body).toEqual({
      error: "Query parameter 'symbols' is required, e.g. /stocks?symbols=AAPL,MSFT",
    });
  });

  it("rejects blank and repeated (non-string) symbols parameters", async () => {
    expect((await requestApp(app, { url: "/stocks?symbols=%20" })).status).toBe(400);
    expect((await requestApp(app, { url: "/stocks?symbols=AAPL&symbols=MSFT" })).status).toBe(400);
  });

  it("rejects invalid symbols and lists them", async () => {
    const { status, body } = await requestApp(app, { url: "/stocks?symbols=aapl,aa!" });

    expect(status).toBe(400);
    expect(body).toEqual({ error: "Some symbols are invalid.", invalidSymbols: ["AA!"] });
  });

  it("returns quotes for deduplicated, uppercased symbols", async () => {
    const { status, body } = await requestApp(app, { url: "/stocks?symbols=aapl,msft,aapl" });
    const payload = body as { count: number; results: { symbol: string; status: string; data: { quote: { symbol: string } } }[] };

    expect(status).toBe(200);
    expect(payload.count).toBe(2);
    expect(payload.results.map((result) => result.symbol)).toEqual(["AAPL", "MSFT"]);
    expect(payload.results.every((result) => result.status === "fresh")).toBe(true);
    expect(payload.results[0].data.quote.symbol).toBe("AAPL");
  });

  it("projects requested fields and reports the missing ones", async () => {
    const { status, body } = await requestApp(app, {
      url: "/stocks?symbols=AAPL&fields=quote.regularMarketPrice,missing.path",
    });
    const payload = body as { count: number; results: { data: unknown }[]; fields_missing?: string[] };

    expect(status).toBe(200);
    expect(payload.results[0].data).toEqual({ quote: { regularMarketPrice: 100 } });
    expect(payload.fields_missing).toEqual(["missing.path"]);
  });

  it("omits fields_missing when every requested field resolves", async () => {
    const { body } = await requestApp(app, { url: "/stocks?symbols=AAPL&fields=quote.regularMarketPrice" });
    const payload = body as { fields_missing?: string[] };

    expect("fields_missing" in payload).toBe(false);
  });

  it("maps an unexpected service failure to a 500", async () => {
    control.throwIn.add("stocks");

    const { status, body } = await requestApp(app, { url: "/stocks?symbols=AAPL" });

    expect(status).toBe(500);
    expect(body).toEqual({ error: "Internal server error" });
    expect(console.error).toHaveBeenCalledWith(expect.objectContaining({ message: "stocks route boom" }));
  });
});

describe("GET /options", () => {
  it("rejects a request without symbols and one with an invalid underlying", async () => {
    expect((await requestApp(app, { url: "/options" })).status).toBe(400);
    expect((await requestApp(app, { url: "/options?symbols=AA!!" })).status).toBe(400);
  });

  it("rejects an unparseable expiration and a repeated expiration parameter", async () => {
    const invalid = await requestApp(app, { url: "/options?symbols=AAPL&expiration=not-a-date" });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({
      error: "Query parameter 'expiration' must be a date (e.g. YYYY-MM-DD).",
    });

    const repeated = await requestApp(app, {
      url: "/options?symbols=AAPL&expiration=2026-01-16&expiration=2026-01-17",
    });
    expect(repeated.status).toBe(400);
  });

  it("treats an empty expiration as absent", async () => {
    const { status, body } = await requestApp(app, { url: "/options?symbols=AAPL&expiration=" });
    const payload = body as { results: { data: { options: unknown[] } }[] };

    expect(status).toBe(200);
    expect(payload.results[0].data.options).toHaveLength(CHAIN_FIXTURE.options.length);
  });

  it("returns the full chain when no expiration is requested", async () => {
    const { status, body } = await requestApp(app, { url: "/options?symbols=AAPL" });
    const payload = body as { count: number; results: { status: string; data: unknown }[] };

    expect(status).toBe(200);
    expect(payload.count).toBe(1);
    expect(payload.results[0].status).toBe("fresh");
    expect((payload.results[0].data as { options: unknown[] }).options).toHaveLength(CHAIN_FIXTURE.options.length);
  });

  it("filters the chain to the requested expiration day (all supported date shapes)", async () => {
    const { status, body } = await requestApp(app, {
      url: "/options?symbols=AAPL&expiration=2026-01-16",
    });
    const payload = body as { results: { data: { options: { strike: number }[] } }[] };

    expect(status).toBe(200);
    expect(payload.results[0].data.options.map((row) => row.strike)).toEqual([1, 3, 4, 5]);
    expect(yahooState.lastCall("options")?.args[1]).toEqual({ date: "2026-01-16" });
  });

  it("normalizes a non-ISO expiration parameter to a day", async () => {
    const { status, body } = await requestApp(app, {
      url: "/options?symbols=AAPL&expiration=2026-01-16T00:00:00Z",
    });
    const payload = body as { results: { data: { options: { strike: number }[] } }[] };

    expect(status).toBe(200);
    expect(payload.results[0].data.options.map((row) => row.strike)).toEqual([1, 3, 4, 5]);
  });

  it("passes non-object chain payloads through the expiration filter untouched", async () => {
    yahooState.setResult("options", (symbol: string) => {
      if (symbol === "NULLCO") return null;
      if (symbol === "ARRAYCO") return [{ strike: 1 }];
      return { quote: { symbol } }; // object without an options array
    });

    const { status, body } = await requestApp(app, {
      url: "/options?symbols=NULLCO,ARRAYCO,NOOPTS&expiration=2026-01-16",
    });
    const payload = body as { results: { symbol: string; data: unknown }[] };

    expect(status).toBe(200);
    expect(payload.results[0].data).toBeNull();
    expect(payload.results[1].data).toEqual([{ strike: 1 }]);
    expect(payload.results[2].data).toEqual({ quote: { symbol: "NOOPTS" } });
  });

  it("maps an unexpected service failure to a 500", async () => {
    control.throwIn.add("options");

    const { status, body } = await requestApp(app, { url: "/options?symbols=AAPL" });

    expect(status).toBe(500);
    expect(body).toEqual({ error: "Internal server error" });
  });

  it("passes error results without data through the expiration filter", async () => {
    yahooState.setError("options", new Error("chain down"));

    const { status, body } = await requestApp(app, {
      url: "/options?symbols=AAPL&expiration=2026-01-16",
    });
    const payload = body as { results: Record<string, unknown>[] };

    expect(status).toBe(200);
    expect(payload.results[0]).toEqual({ symbol: "AAPL", status: "error", error: "chain down" });
    expect("data" in payload.results[0]).toBe(false);
  });
});

describe("GET /options/contract", () => {
  beforeEach(() => {
    yahooState.setResult("quote", { symbol: "AAPL260116C00150000", regularMarketPrice: 2 });
  });

  it("requires a symbol or symbols parameter", async () => {
    const { status, body } = await requestApp(app, { url: "/options/contract" });

    expect(status).toBe(400);
    expect((body as { error: string }).error).toContain("'symbol' (one OCC) or 'symbols'");
  });

  it("rejects malformed OCC symbols in both forms", async () => {
    const single = await requestApp(app, { url: "/options/contract?symbol=AAPL" });
    expect(single.status).toBe(400);
    expect(single.body).toEqual({ error: "Option symbol is invalid.", symbol: "AAPL" });

    const list = await requestApp(app, { url: "/options/contract?symbols=AAPL,SHORT" });
    expect(list.status).toBe(400);
    expect(list.body).toEqual({ error: "Some option symbols are invalid.", invalidSymbols: ["AAPL", "SHORT"] });
  });

  it("rejects a symbols parameter that normalizes to nothing", async () => {
    const { status, body } = await requestApp(app, { url: "/options/contract?symbols=,,," });

    expect(status).toBe(400);
    expect(body).toEqual({
      error: "Query parameter 'symbols' must list at least one OCC, e.g. /options/contract?symbols=OCC1,OCC2",
    });
  });

  it("returns one contract for the single-symbol form", async () => {
    const { status, body } = await requestApp(app, { url: "/options/contract?symbol=aapl260116c00150000" });
    const payload = body as { symbol: string; status: string; data: unknown };

    expect(status).toBe(200);
    expect(payload.symbol).toBe("AAPL260116C00150000");
    expect(payload.status).toBe("fresh");
    expect(payload.data).toEqual({ symbol: "AAPL260116C00150000", regularMarketPrice: 2 });
  });

  it("returns a list for the symbols form", async () => {
    const { status, body } = await requestApp(app, {
      url: "/options/contract?symbols=AAPL260116C00150000,AAPL260116P00150000",
    });
    const payload = body as { count: number; results: { symbol: string }[] };

    expect(status).toBe(200);
    expect(payload.count).toBe(2);
    expect(payload.results.map((result) => result.symbol)).toEqual([
      "AAPL260116C00150000",
      "AAPL260116P00150000",
    ]);
  });

  it("falls back to the symbol parameter when symbols is empty", async () => {
    const { status, body } = await requestApp(app, {
      url: "/options/contract?symbols=&symbol=AAPL260116C00150000",
    });

    expect(status).toBe(200);
    expect((body as { symbol: string }).symbol).toBe("AAPL260116C00150000");
  });

  it("maps an unexpected service failure to a 500", async () => {
    control.throwIn.add("contract");

    const { status } = await requestApp(app, { url: "/options/contract?symbol=AAPL260116C00150000" });

    expect(status).toBe(500);
  });
});

describe("GET /rates", () => {
  it("returns the full rates payload", async () => {
    installUpstreamFetch();

    const { status, body } = await requestApp(app, { url: "/rates" });
    const payload = body as { status: string; data: { date: string; treasury: unknown[] } };

    expect(status).toBe(200);
    expect(payload.status).toBe("fresh");
    expect(payload.data.date).toBe("09/25/2026");
    expect(payload.data.treasury.length).toBeGreaterThan(0);
  });

  it("projects requested fields and reports missing ones", async () => {
    installUpstreamFetch();

    const { status, body } = await requestApp(app, { url: "/rates?fields=date,missing.thing" });
    const payload = body as { data: unknown; fields_missing?: string[] };

    expect(status).toBe(200);
    expect(payload.data).toEqual({ date: "09/25/2026" });
    expect(payload.fields_missing).toEqual(["missing.thing"]);
  });

  it("omits fields_missing when every requested field resolves", async () => {
    installUpstreamFetch();

    const { body } = await requestApp(app, { url: "/rates?fields=date" });
    const payload = body as { data: unknown; fields_missing?: string[] };

    expect(payload.data).toEqual({ date: "09/25/2026" });
    expect("fields_missing" in payload).toBe(false);
  });

  it("ignores fields when the result carries no data", async () => {
    installFetch(() => textResponse("nope", 500));

    const { status, body } = await requestApp(app, { url: "/rates?fields=date" });

    expect(status).toBe(200);
    expect(body).toEqual({ status: "error", error: "Treasury.gov HTTP 500" });
  });

  it("maps an unexpected service failure to a 500", async () => {
    control.throwIn.add("rates");

    const { status } = await requestApp(app, { url: "/rates" });

    expect(status).toBe(500);
  });
});

describe("GET /bullions", () => {
  it("defaults to both gold and silver", async () => {
    installUpstreamFetch();

    const { status, body } = await requestApp(app, { url: "/bullions" });
    const payload = body as { count: number; results: { symbol: string; status: string; data: { price: number } }[] };

    expect(status).toBe(200);
    expect(payload.count).toBe(2);
    expect(payload.results.map((result) => result.symbol)).toEqual(["XAU", "XAG"]);
    expect(payload.results.every((result) => result.status === "fresh")).toBe(true);
    expect(payload.results[0].data.price).toBe(2400.5);
  });

  it("rejects unsupported symbols", async () => {
    const { status, body } = await requestApp(app, { url: "/bullions?symbols=XAU,BTC" });

    expect(status).toBe(400);
    expect(body).toEqual({
      error: "Some symbols are invalid. Supported: XAU (gold), XAG (silver)",
      invalidSymbols: ["BTC"],
    });
  });

  it("returns only the requested symbols and projects fields", async () => {
    installUpstreamFetch();

    const { status, body } = await requestApp(app, { url: "/bullions?symbols=XAU&fields=price,missing" });
    const payload = body as { count: number; results: { symbol: string; data: unknown }[]; fields_missing?: string[] };

    expect(status).toBe(200);
    expect(payload.count).toBe(1);
    expect(payload.results[0].symbol).toBe("XAU");
    expect(payload.results[0].data).toEqual({ price: 2400.5 });
    expect(payload.fields_missing).toEqual(["missing"]);
  });

  it("omits fields_missing when every requested field resolves", async () => {
    installUpstreamFetch();

    const { body } = await requestApp(app, { url: "/bullions?symbols=XAU&fields=price" });
    const payload = body as { fields_missing?: string[] };

    expect("fields_missing" in payload).toBe(false);
  });

  it("maps an unexpected service failure to a 500", async () => {
    control.throwIn.add("bullions");

    const { status } = await requestApp(app, { url: "/bullions" });

    expect(status).toBe(500);
  });
});
