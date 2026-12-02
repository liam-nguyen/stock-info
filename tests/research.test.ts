import { beforeEach, describe, expect, it, vi } from "vitest";

import { curate } from "../src/research/curate";
import { passagesOf, searchPassages, splitSections } from "../src/research/filings";
import { highlights } from "../src/research/guide";
import { filingList, lookupCompany, secFacts } from "../src/research/providers/edgar";
import { finnhubFacts } from "../src/research/providers/finnhub";
import { yahooFacts } from "../src/research/providers/yahoo";
import type { CuratedItem, Fact } from "../src/research/types";
import { installFetch, jsonResponse, textResponse } from "./helpers/fetchFake";
import { requestApp } from "./helpers/probe";
import { redisState } from "./helpers/redisFake";
import { yahooState } from "./helpers/yahooFake";

vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));
vi.mock("yahoo-finance2", () => import("./helpers/yahooFake"));

import { createApp } from "../src/app";
import { openApiSpec } from "../src/research/openapi";

const app = createApp();

const fact = (field: string, value: Fact["value"], source: string, extra: Partial<Fact> = {}): Fact => ({
    field,
    label: field,
    value,
    unit: typeof value === "string" ? "text" : "number",
    source,
    ...extra,
});

describe("curate: which number the dashboard shows", () => {
    it("takes market data from Yahoo first and says when Finnhub agrees", () => {
        const items = curate([fact("price", 100, "finnhub"), fact("price", 100.4, "yahoo")]).flatMap((s) => s.items);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ value: 100.4, source: "yahoo", agreement: "agree" });
        expect(items[0].others).toEqual([{ source: "finnhub", value: 100, period: undefined }]);
    });

    it("flags a disagreement beyond the tolerance and still lists the other value", () => {
        const item = curate([fact("price", 100, "yahoo"), fact("price", 110, "finnhub")])[0].items[0];
        expect(item.value).toBe(100);
        expect(item.agreement).toBe("differs");
        expect(item.others[0].value).toBe(110);
    });

    it("prefers the SEC for filed numbers, even when Yahoo reports one", () => {
        const item = curate([fact("shares_outstanding", 15_000, "yahoo"), fact("shares_outstanding", 15_100, "sec")])[0].items[0];
        expect(item.source).toBe("sec");
        expect(item.agreement).toBe("agree");
    });

    it("keeps a full-year number and a trailing-twelve-month number as separate items, so they never conflict", () => {
        const items = curate([
            fact("revenue_fy", 391, "sec", { period: "FY2025" }),
            fact("revenue_ttm", 420, "yahoo", { period: "TTM" }),
        ]).flatMap((s) => s.items);
        expect(items.map((i) => `${i.field}:${i.agreement}`)).toEqual(["revenue_fy:single", "revenue_ttm:single"]);
    });

    it("compares text ignoring case and leaves unknown fields out of the dashboard", () => {
        const items = curate([fact("sector", "Technology", "yahoo"), fact("sector", "technology", "finnhub"), fact("mystery", 1, "yahoo")]).flatMap((s) => s.items);
        expect(items.map((i) => i.field)).toEqual(["sector"]);
        expect(items[0].agreement).toBe("agree");
    });

    it("keeps a single source as single, and drops empty values", () => {
        const items = curate([fact("beta", 1.2, "yahoo"), fact("pe_forward", null, "yahoo")]).flatMap((s) => s.items);
        expect(items).toHaveLength(1);
        expect(items[0].agreement).toBe("single");
    });
});

const YAHOO_SUMMARY = {
    price: { longName: "Apple Inc.", exchangeName: "NasdaqGS", regularMarketPrice: 243.5, marketCap: 3_600_000_000_000 },
    summaryDetail: { fiftyTwoWeekHigh: 260, fiftyTwoWeekLow: 169, beta: 1.2, trailingPE: 36.5, dividendYield: 0.0044 },
    defaultKeyStatistics: { sharesOutstanding: 14_800_000_000, trailingEps: 6.7, priceToBook: 52 },
    financialData: { totalRevenue: 410e9, grossMargins: 0.46, recommendationKey: "buy", targetMeanPrice: 270, numberOfAnalystOpinions: 40 },
    assetProfile: { sector: "Technology", industry: "Consumer Electronics", fullTimeEmployees: 164000 },
};

describe("yahooFacts", () => {
    it("turns the summary into facts with the shared units", () => {
        const facts = yahooFacts("AAPL", YAHOO_SUMMARY);
        const by = (f: string) => facts.find((x) => x.field === f);
        expect(by("price")).toMatchObject({ value: 243.5, unit: "usd", source: "yahoo" });
        expect(by("dividend_yield")?.value).toBeCloseTo(0.44, 5);
        expect(by("gross_margin")?.value).toBeCloseTo(46, 5);
        expect(by("recommendation")?.value).toBe("buy");
        expect(by("sector")?.value).toBe("Technology");
        expect(facts.every((f) => f.url?.includes("finance.yahoo.com/quote/AAPL"))).toBe(true);
    });

    it("returns nothing for an empty answer", () => {
        expect(yahooFacts("X", {})).toEqual([]);
        expect(yahooFacts("X", null)).toEqual([]);
    });
});

describe("PEG and PEGY", () => {
    const by = (facts: Fact[], f: string) => facts.find((x) => x.field === f);

    it("uses Yahoo's PEG, implies the growth from it, and adds the dividend yield for PEGY", () => {
        const facts = yahooFacts("AAPL", { summaryDetail: { trailingPE: 40, dividendYield: 0.01 }, defaultKeyStatistics: { pegRatio: 4 } });
        expect(by(facts, "peg")).toMatchObject({ value: 4, period: "now" });
        // growth implied by the PEG is 40 / 4 = 10%; with a 1% yield: 40 / 11
        expect(by(facts, "pegy")?.value).toBeCloseTo(40 / 11, 5);
        expect(by(facts, "pegy")?.period).toBe("derived from Yahoo");
    });

    it("falls back to the analysts' next-year growth when Yahoo has no PEG", () => {
        const facts = yahooFacts("X", { summaryDetail: { trailingPE: 30 }, earningsTrend: { trend: [{ period: "0y", growth: 0.05 }, { period: "+1y", growth: 0.2 }] } });
        expect(by(facts, "peg")?.value).toBeCloseTo(1.5, 5);
        expect(by(facts, "pegy")?.value).toBeCloseTo(1.5, 5);
    });

    it("gives neither when growth is unknown or the P/E is not positive", () => {
        expect(by(yahooFacts("X", { summaryDetail: { trailingPE: 30 } }), "peg")).toBeUndefined();
        expect(by(yahooFacts("X", { summaryDetail: { trailingPE: -5 }, earningsTrend: { trend: [{ period: "+1y", growth: 0.3 }] } }), "peg")).toBeUndefined();
    });
});

const item = (field: string, value: number): CuratedItem => ({ field, label: field, value, unit: "ratio", source: "yahoo", agreement: "single", others: [] });

describe("highlights: the learning cards", () => {
    const verdict = (field: string, value: number) => highlights([item(field, value)])[0].assessment;

    it("reads P/E in bands, with the edges going to the higher band", () => {
        expect(verdict("pe_trailing", 5).tone).toBe("neutral");
        expect(verdict("pe_trailing", 14.9)).toMatchObject({ tone: "good", label: "Reasonable" });
        expect(verdict("pe_trailing", 15).tone).toBe("fair");
        expect(verdict("pe_trailing", 39.4)).toMatchObject({ tone: "caution", label: "Pricey" });
        expect(verdict("pe_trailing", 80).tone).toBe("danger");
    });

    it("reads PEG and PEGY: under 1 is cheap for the growth, over 3 is very pricey, none or negative is not meaningful", () => {
        expect(verdict("peg", 0.8).label).toBe("Cheap for its growth");
        expect(verdict("peg", 1.5).tone).toBe("fair");
        expect(verdict("pegy", 2.5).tone).toBe("caution");
        expect(verdict("pegy", 4).tone).toBe("danger");
        expect(verdict("peg", -1).label).toBe("Not meaningful");
    });

    it("treats debt, margins and returns in the right direction", () => {
        expect(verdict("debt_to_equity", 0.3).tone).toBe("good");
        expect(verdict("debt_to_equity", 4).tone).toBe("danger");
        expect(verdict("roe", 142).tone).toBe("good");
        expect(verdict("roe", -3).tone).toBe("danger");
        expect(verdict("profit_margin", 27.6).tone).toBe("good");
        expect(verdict("revenue_growth_fy", -2).label).toBe("Shrinking");
        expect(verdict("dividend_yield", 8).tone).toBe("caution");
    });

    it("carries the teaching text and the full ranges, and skips stats that are missing or not numbers", () => {
        const [h] = highlights([item("peg", 2.2)]);
        expect(h.learn.what).toContain("growth");
        expect(h.learn.formula).toContain("P/E");
        expect(h.learn.ranges.map((r) => r.label)).toEqual(["Not meaningful", "Cheap for its growth", "Fairly priced for its growth", "Pricey for its growth", "Very pricey for its growth"]);
        expect(h.learn.ranges[0].from).toBeNull();
        expect(h.learn.ranges.at(-1)?.to).toBeNull();
        expect(highlights([{ ...item("pe_trailing", 1), value: "n/a" }, item("beta", 1)])).toEqual([]);
    });

    it("lists the cards in teaching order", () => {
        const fields = ["revenue_growth_fy", "peg", "pe_trailing", "pegy", "pe_forward"].map((f) => item(f, 1));
        expect(highlights(fields).map((h) => h.field)).toEqual(["pe_trailing", "pe_forward", "peg", "pegy", "revenue_growth_fy"]);
    });
});

describe("finnhubFacts", () => {
    it("converts millions and keeps percent yields", () => {
        const facts = finnhubFacts("AAPL", {
            quote: { c: 243.4 },
            profile: { name: "Apple Inc", marketCapitalization: 3_590_000, shareOutstanding: 14_790 },
            metric: { metric: { "52WeekHigh": 259, peTTM: 36.4, dividendYieldIndicatedAnnual: 0.45 } },
            reco: [{ strongBuy: 10, buy: 20, hold: 8, sell: 1, strongSell: 0 }],
        });
        const by = (f: string) => facts.find((x) => x.field === f);
        expect(by("market_cap")?.value).toBe(3_590_000_000_000);
        expect(by("shares_outstanding")?.value).toBe(14_790_000_000);
        expect(by("dividend_yield")?.value).toBe(0.45);
        expect(by("analyst_count")?.value).toBe(39);
    });
});

const COMPANY = { cik: "0000320193", name: "Apple Inc." };

/** Annual figures the way SEC publishes them: quarterly rows, an old year, and a 10-K row for the newest year. */
const FACTS = {
    facts: {
        dei: { EntityCommonStockSharesOutstanding: { units: { shares: [{ end: "2026-10-16", val: 14_700_000_000, accn: "0000320193-26-000026", form: "10-K", filed: "2026-11-03" }] } } },
        "us-gaap": {
            Revenues: { units: { USD: [{ start: "2020-01-01", end: "2020-12-31", val: 1, accn: "old", fy: 2020, fp: "FY", form: "10-K", filed: "2021-02-01" }] } },
            RevenueFromContractWithCustomerExcludingAssessedTax: {
                units: {
                    USD: [
                        { start: "2024-09-29", end: "2025-09-27", val: 400_000, accn: "0000320193-25-000079", fy: 2025, fp: "FY", form: "10-K", filed: "2025-10-31" },
                        { start: "2025-09-28", end: "2026-09-26", val: 440_000, accn: "0000320193-26-000026", fy: 2026, fp: "FY", form: "10-K", filed: "2026-11-03" },
                        { start: "2026-06-28", end: "2026-09-26", val: 110_000, accn: "0000320193-26-000026", fy: 2026, fp: "Q4", form: "10-K", filed: "2026-11-03" },
                        { start: "2026-03-29", end: "2026-06-27", val: 99_000, accn: "q3", fy: 2026, fp: "Q3", form: "10-Q", filed: "2026-08-01" },
                    ],
                },
            },
            Assets: { units: { USD: [{ end: "2026-09-26", val: 360_000, accn: "0000320193-26-000026", fy: 2026, fp: "FY", form: "10-K", filed: "2026-11-03" }] } },
        },
    },
};

describe("secFacts", () => {
    it("reads the newest full year from the 10-K, ignoring quarters and other forms", () => {
        const facts = secFacts(COMPANY, FACTS);
        const by = (f: string) => facts.find((x) => x.field === f);
        expect(by("revenue_fy")).toMatchObject({ value: 440_000, source: "sec", asOf: "2026-09-26" });
        expect(by("revenue_fy")?.period).toBe("FY2026 (ended 2026-09-26)");
        expect(by("revenue_growth_fy")?.value).toBeCloseTo(10, 5);
        expect(by("total_assets")?.value).toBe(360_000);
        expect(by("shares_outstanding")?.value).toBe(14_700_000_000);
        expect(by("revenue_fy")?.url).toBe("https://www.sec.gov/Archives/edgar/data/320193/000032019326000026/");
    });

    it("skips lines a company never filed", () => {
        expect(secFacts(COMPANY, { facts: {} }).map((f) => f.field)).toEqual(["name"]);
    });
});

const SUBMISSIONS = {
    filings: {
        recent: {
            form: ["8-K", "10-K", "4", "10-Q"],
            accessionNumber: ["0000320193-26-000030", "0000320193-26-000026", "x", "0000320193-26-000020"],
            filingDate: ["2026-11-20", "2026-11-03", "2026-11-02", "2026-08-01"],
            reportDate: ["2026-11-19", "2026-09-26", "", "2026-06-27"],
            primaryDocument: ["a8k.htm", "aapl-20260926.htm", "f4.xml", "aapl-q3.htm"],
        },
    },
};

describe("filingList", () => {
    it("lists the forms a person reads, newest first, with document links", () => {
        const list = filingList(COMPANY, SUBMISSIONS);
        expect(list.map((f) => f.form)).toEqual(["8-K", "10-K", "10-Q"]);
        expect(list[1].url).toBe("https://www.sec.gov/Archives/edgar/data/320193/000032019326000026/aapl-20260926.htm");
    });
});

const TENK_TEXT = [
    "Table of contents",
    "Item 1. Business 3",
    "Item 1A. Risk Factors 9",
    "Item 7. Management's Discussion 20",
    "",
    "Item 1. Business",
    `The Company designs smartphones and services. ${"We sell products worldwide through retail and online stores. ".repeat(12)}`,
    "Item 1A. Risk Factors",
    `Supply chain concentration in Asia could disrupt production of devices. ${"Currency swings may reduce our margins in some markets. ".repeat(12)}`,
    "Item 7. Management's Discussion and Analysis",
    `Net sales increased because of services growth. ${"Gross margin improved on a better mix of higher-margin services. ".repeat(12)}`,
].join("\n");

describe("10-K text", () => {
    it("cuts into Items and prefers the real section over the table of contents", () => {
        const sections = splitSections(TENK_TEXT);
        expect(Object.keys(sections).sort()).toEqual(["1", "1A", "7"]);
        expect(sections["1A"]).toContain("Supply chain concentration");
        expect(sections["1"].length).toBeGreaterThan(400);
    });

    it("searches passages: every word must appear, and the item is named", () => {
        const passages = passagesOf({ form: "10-K", filed: "2026-11-03", url: "https://example/10k", sections: splitSections(TENK_TEXT) });
        const hits = searchPassages(passages, "supply chain asia", 5);
        expect(hits).toHaveLength(1);
        expect(hits[0].where).toContain("Item 1A Risk factors");
        expect(hits[0].url).toBe("https://example/10k");
        expect(searchPassages(passages, "supply bananas", 5)).toEqual([]);
        expect(searchPassages(passages, "  ", 5)).toEqual([]);
    });
});

function installSec(opts: { documentStatus?: number } = {}): void {
    installFetch((url) => {
        if (url.includes("efts.sec.gov")) {
            return jsonResponse({ hits: { hits: [{ _id: "1", _source: { entity: "Apple Inc. Holdings (APLE)" } }, { _id: "320193", _source: { entity: "Apple Inc. (AAPL)" } }] } });
        }
        if (url.includes("companyfacts")) {
            return jsonResponse(FACTS);
        }
        if (url.includes("submissions")) {
            return jsonResponse(SUBMISSIONS);
        }
        if (url.includes("/Archives/edgar/")) {
            return opts.documentStatus && opts.documentStatus !== 200 ? textResponse("blocked", opts.documentStatus) : textResponse(`<html><body>${TENK_TEXT.split("\n").map((l) => `<p>${l}</p>`).join("")}</body></html>`);
        }
        throw new Error(`unexpected fetch ${url}`);
    });
}

describe("lookupCompany", () => {
    it("picks the entity that lists the ticker, not the first name match", async () => {
        installSec();
        expect(await lookupCompany("AAPL")).toEqual({ cik: "0000320193", name: "Apple Inc." });
    });

    it("returns null when no entity lists the ticker", async () => {
        installSec();
        expect(await lookupCompany("ZZZZ")).toBeNull();
    });
});

beforeEach(() => {
    redisState.reset();
    yahooState.reset();
    yahooState.setResult("quoteSummary", YAHOO_SUMMARY);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("GET /research/:symbol (dashboard)", () => {
    it("merges Yahoo and SEC into curated sections and reports each source", async () => {
        installSec();
        const res = await requestApp(app, { url: "/research/aapl" });
        expect(res.status).toBe(200);
        const body = res.body as { symbol: string; name: string; sources: { id: string; status: string }[]; sections: { id: string; items: { field: string; source: string; agreement: string }[] }[] };
        expect(body.symbol).toBe("AAPL");
        expect(body.name).toBe("Apple Inc.");
        expect(body.sources.map((s) => `${s.id}:${s.status}`)).toEqual(["yahoo:ok", "sec:ok", "finnhub:skipped"]);
        const item = (field: string) => body.sections.flatMap((s) => s.items).find((i) => i.field === field);
        expect(item("price")?.source).toBe("yahoo");
        expect(item("revenue_fy")?.source).toBe("sec");
        expect(item("shares_outstanding")).toMatchObject({ source: "sec", agreement: "agree" });
        const cards = (res.body as { highlights: { field: string; assessment: { tone: string } }[] }).highlights;
        expect(cards.map((c) => c.field)).toEqual(expect.arrayContaining(["pe_trailing", "price_to_book", "dividend_yield", "revenue_growth_fy"]));
        expect(cards.find((c) => c.field === "pe_trailing")?.assessment.tone).toBe("caution");
    });

    it("keeps working when one source fails", async () => {
        installSec();
        yahooState.setError("quoteSummary", new Error("yahoo down"));
        const body = (await requestApp(app, { url: "/research/AAPL" })).body as { sources: { id: string; status: string; error?: string }[]; sections: { items: { field: string }[] }[] };
        expect(body.sources[0]).toMatchObject({ id: "yahoo", status: "error", error: "yahoo down" });
        expect(body.sections.flatMap((s) => s.items).some((i) => i.field === "revenue_fy")).toBe(true);
    });

    it("serves the last good facts, marked stale, when a refresh fails", async () => {
        installSec();
        await requestApp(app, { url: "/research/AAPL/sources" });
        for (const [k, v] of redisState.data) {
            const rec = JSON.parse(v) as { fetchedAt: number };
            rec.fetchedAt = Date.now() - 3 * 3600 * 1000;
            redisState.data.set(k, JSON.stringify(rec));
        }
        yahooState.setError("quoteSummary", new Error("yahoo down"));
        const sources = ((await requestApp(app, { url: "/research/AAPL/sources" })).body as { sources: { id: string; status: string; stale?: boolean; facts: unknown[] }[] }).sources;
        expect(sources[0]).toMatchObject({ id: "yahoo", status: "ok", stale: true });
        expect(sources[0].facts.length).toBeGreaterThan(5);
    });

    it("answers 404 for a symbol no source knows, and says what each source said", async () => {
        installFetch((url) => (url.includes("efts.sec.gov") ? jsonResponse({ hits: { hits: [] } }) : textResponse("x", 404)));
        yahooState.setError("quoteSummary", new Error("Not Found"));
        const res = await requestApp(app, { url: "/research/ZZZZ" });
        expect(res.status).toBe(404);
        expect((res.body as { sources: { id: string; status: string }[] }).sources.map((s) => `${s.id}:${s.status}`)).toEqual(["yahoo:error", "sec:ok", "finnhub:skipped"]);
    });

    it("rejects a bad symbol", async () => {
        expect((await requestApp(app, { url: "/research/not%20a%20symbol!" })).status).toBe(400);
    });
});

describe("GET /research/:symbol/raw", () => {
    it("shows every source's facts and filters by text and source", async () => {
        installSec();
        const all = (await requestApp(app, { url: "/research/AAPL/raw?q=shares" })).body as { facts: { source: string; field: string }[] };
        expect(all.facts.filter((f) => f.field === "shares_outstanding").map((f) => f.source).sort()).toEqual(["sec", "yahoo"]);
        const onlySec = (await requestApp(app, { url: "/research/AAPL/raw?q=shares&source=sec" })).body as { facts: { source: string }[] };
        expect(onlySec.facts.every((f) => f.source === "sec")).toBe(true);
    });

    it("adds matching passages from the annual report, each with its source and place", async () => {
        installSec();
        const body = (await requestApp(app, { url: "/research/AAPL/raw?q=supply%20chain" })).body as { passages: { source: string; where: string; url: string }[]; note?: string };
        expect(body.note).toBeUndefined();
        expect(body.passages).toHaveLength(1);
        expect(body.passages[0].where).toContain("Item 1A");
        expect(body.passages[0].source).toBe("sec");
    });

    it("says why the report text is missing instead of failing", async () => {
        installSec({ documentStatus: 403 });
        const res = await requestApp(app, { url: "/research/AAPL/raw?q=supply" });
        const body = res.body as { facts: unknown[]; passages: unknown[]; note: string };
        expect(res.status).toBe(200);
        expect(body.passages).toEqual([]);
        expect(body.note).toContain("403");
    });
});

describe("filings and the annual report", () => {
    it("lists filings and the Items of the latest 10-K, then returns one Item", async () => {
        installSec();
        const list = (await requestApp(app, { url: "/research/AAPL/filings" })).body as { filings: { form: string }[] };
        expect(list.filings[0].form).toBe("8-K");
        const k = (await requestApp(app, { url: "/research/AAPL/10k" })).body as { form: string; sections: { item: string; title: string }[] };
        expect(k.form).toBe("10-K");
        expect(k.sections.map((s) => s.item)).toEqual(["1", "1A", "7"]);
        const item = (await requestApp(app, { url: "/research/AAPL/10k?section=1a" })).body as { item: string; text: string };
        expect(item.item).toBe("1A");
        expect(item.text).toContain("Supply chain");
    });
});

describe("GET /research/search", () => {
    it("returns tickers for a name", async () => {
        yahooState.setResult("search", { quotes: [{ symbol: "AAPL", longname: "Apple Inc.", quoteType: "EQUITY", exchDisp: "NASDAQ" }, { symbol: "AAPL.X", quoteType: "CURRENCY" }] });
        const body = (await requestApp(app, { url: "/research/search?q=apple" })).body as { results: { symbol: string; name: string }[] };
        expect(body.results).toEqual([{ symbol: "AAPL", name: "Apple Inc.", exchange: "NASDAQ" }]);
        expect((await requestApp(app, { url: "/research/search?q=" })).status).toBe(400);
    });
});

describe("openapi.json", () => {
    it("lists every research route, so graph-api can expose them", async () => {
        const res = await requestApp(app, { url: "/openapi.json" });
        expect(res.status).toBe(200);
        const paths = Object.keys((res.body as typeof openApiSpec).paths);
        for (const p of ["/research/search", "/research/{symbol}", "/research/{symbol}/sources", "/research/{symbol}/raw", "/research/{symbol}/filings", "/research/{symbol}/10k", "/stocks", "/history", "/earnings"]) {
            expect(paths).toContain(p);
        }
    });
});
