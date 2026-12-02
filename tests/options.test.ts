import { beforeEach, describe, expect, it, vi } from "vitest";

import { impliedVol, normCdf, price, probAbove, realisedVol } from "../src/options/bs";
import { EvalError, evaluateOption, listExpirations, normaliseChain, overallOf, runChecks, type Chain, type ChainRow, type Context, type Deps } from "../src/options/evaluate";
import { parseCommentary } from "../src/options/llm";
import { redisState } from "./helpers/redisFake";
import { requestApp } from "./helpers/probe";
import { yahooState } from "./helpers/yahooFake";
import { installFetch, jsonResponse } from "./helpers/fetchFake";

vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));
vi.mock("yahoo-finance2", () => import("./helpers/yahooFake"));

import { createApp } from "../src/app";
import { openApiSpec } from "../src/research/openapi";

describe("pricing model", () => {
    it("matches the textbook values (S=100, K=100, 1 year, 5% rate, 20% volatility)", () => {
        const c = price("call", 100, 100, 1, 0.05, 0.2);
        const p = price("put", 100, 100, 1, 0.05, 0.2);
        expect(c.price).toBeCloseTo(10.4506, 3);
        expect(p.price).toBeCloseTo(5.5735, 3);
        expect(c.delta).toBeCloseTo(0.6368, 3);
        expect(p.delta).toBeCloseTo(-0.3632, 3);
        expect(c.gamma).toBeCloseTo(0.01876, 4);
        expect(c.vegaPer1Pct).toBeCloseTo(0.3752, 3);
        expect(c.thetaPerDay * 365).toBeCloseTo(-6.414, 2);
        expect(c.price - p.price).toBeCloseTo(100 - 100 * Math.exp(-0.05), 6); // put-call parity
    });

    it("gives the intrinsic value at expiry and handles zero volatility", () => {
        expect(price("call", 110, 100, 0, 0.04, 0.3).price).toBe(10);
        expect(price("put", 110, 100, 0, 0.04, 0.3).price).toBe(0);
        expect(price("put", 90, 100, 0.5, 0, 0).price).toBe(10);
    });

    it("solves implied volatility back from a price, and says no when it cannot", () => {
        const v = price("call", 350, 360, 0.2, 0.04, 0.31, 0.003).price;
        expect(impliedVol("call", v, 350, 360, 0.2, 0.04, 0.003)).toBeCloseTo(0.31, 4);
        expect(impliedVol("put", 0.5, 100, 100, 0, 0.04)).toBeNull(); // no time left
        expect(impliedVol("call", 1000, 100, 100, 1, 0.04)).toBeNull(); // above any volatility's price
        expect(impliedVol("call", 0, 100, 100, 1, 0.04)).toBeNull();
    });

    it("computes the chance of finishing above a level", () => {
        expect(normCdf(0)).toBeCloseTo(0.5, 6);
        expect(normCdf(1.96)).toBeCloseTo(0.975, 3);
        expect(probAbove(100, 100, 1, 0, 0.2)).toBeCloseTo(0.4602, 3);
        expect(probAbove(120, 100, 0, 0, 0.2)).toBe(1);
        expect(probAbove(100, 130, 0.1, 0.04, 0.2)).toBeLessThan(0.05);
    });

    it("measures realised volatility from closing prices", () => {
        const flat = Array.from({ length: 40 }, () => 100);
        expect(realisedVol(flat, 30)).toBeCloseTo(0, 8);
        const zigzag = Array.from({ length: 41 }, (_, i) => 100 * (i % 2 ? 1.01 : 1));
        const v = realisedVol(zigzag, 30) as number;
        expect(v).toBeGreaterThan(0.15);
        expect(v).toBeLessThan(0.2);
        expect(realisedVol([100, 101], 30)).toBeNull(); // too short
    });
});

const NOW = Date.parse("2026-12-02T15:00:00Z");
const row = (strike: number, o: Partial<ChainRow> = {}): ChainRow => ({ contractSymbol: `X${strike}`, strike, lastPrice: 8, bid: 7.9, ask: 8.1, volume: 500, openInterest: 2000, impliedVolatility: 0.3, ...o });
const chain = (o: Partial<Chain> = {}): Chain => ({ price: 100, expirations: ["2027-01-15", "2027-02-19"], strikes: [90, 95, 100, 105, 110], calls: [row(90), row(100), row(110)], puts: [row(90), row(100), row(110)], ...o });
const ctx = (o: Partial<Context> = {}): Context => ({ name: "Example Inc.", earningsAt: null, exDividend: null, dividendYield: 0.01, high52w: 120, low52w: 80, beta: 1.1, stats: [{ label: "P/E", value: 20, tone: "fair", unit: "ratio" }], ...o });
const closes = Array.from({ length: 260 }, (_, i) => 100 * Math.exp(0.002 * Math.sin(i) * 3));

const deps = (o: { chain?: Chain; ctx?: Context; narrate?: Deps["narrate"] } = {}): Deps => ({
    getChain: async (_s, date) => (date ? (o.chain ?? chain()) : { ...(o.chain ?? chain()), calls: [], puts: [] }),
    getCloses: async () => closes,
    getContext: async () => o.ctx ?? ctx(),
    narrate: o.narrate ?? (async () => ({ summary: "Plain words.", worksIf: ["It rises."], risks: ["It falls."], alternatives: [], askYourself: ["Can I lose this?"] })),
    now: () => NOW,
});

const base = { symbol: "XYZ", type: "call" as const, side: "buy" as const, strike: 100, expiry: "2027-01-15", qty: 1 };

describe("evaluateOption", () => {
    it("works out cost, breakeven, chance and Greeks for a bought call, scaled by contracts", async () => {
        const one = await evaluateOption(base, { narrate: false }, deps());
        expect(one.quote).toMatchObject({ bid: 7.9, ask: 8.1, mid: 8, usedFrom: "mid", live: true, iv: 0.3, ivFrom: "market" });
        expect(one.money).toMatchObject({ premiumPerShare: 8, premiumTotal: 800, atAsk: 810, atBid: 790, maxLoss: 800, maxGain: null, breakeven: 108 });
        expect(one.money.breakevenMovePct).toBeCloseTo(8, 6);
        expect(one.position.dte).toBe(45); // 44 days and 6 hours, counted up
        expect(one.greeks.delta).toBeGreaterThan(0.45);
        expect(one.greeks.delta).toBeLessThan(0.65);
        expect(one.greeks.probProfit).toBeLessThan(one.greeks.probItm);
        expect(one.greeks.positionThetaPerDay).toBeLessThan(0);
        expect(one.market.expectedMove?.low).toBeLessThan(100);
        const five = await evaluateOption({ ...base, qty: 5 }, { narrate: false }, deps());
        expect(five.money.premiumTotal).toBe(4000);
        expect(five.greeks.positionDelta).toBeCloseTo(one.greeks.positionDelta * 5, 6);
        expect(five.payoff).toHaveLength(31);
        expect(five.payoff.find((p) => p.price === 100)?.pnl).toBe(-4000); // out of the money at expiry: lose the premium
        expect(five.payoff.at(-1)).toEqual({ price: 130, pnl: 5 * 100 * (130 - 100 - 8) });
        expect(one.disclaimer).toContain("not advice");
        expect(one.commentary).toBeNull();
    });

    it("flips the payoff for a sold put and bounds its worst case", async () => {
        const e = await evaluateOption({ ...base, type: "put", side: "sell" }, { narrate: false }, deps());
        expect(e.money).toMatchObject({ maxGain: 800, maxLoss: (100 - 8) * 100, breakeven: 92 });
        expect(e.greeks.probProfit).toBeGreaterThan(0.5);
        expect(e.payoff.find((p) => p.price === 100)?.pnl).toBe(800);
        expect(e.checks.find((c) => c.id === "risk")?.tone).toBe("caution");
        expect(e.greeks.positionThetaPerDay).toBeGreaterThan(0); // decay earns the seller money
    });

    it("calls a sold call unlimited risk", async () => {
        const e = await evaluateOption({ ...base, side: "sell" }, { narrate: false }, deps());
        expect(e.money.maxLoss).toBeNull();
        expect(e.checks.find((c) => c.id === "risk")).toMatchObject({ tone: "danger" });
    });

    it("uses the last trade when the market is closed, and says so", async () => {
        const closed = chain({ calls: [row(100, { bid: 0, ask: 0, lastPrice: 6.5, openInterest: 0, volume: 900 })] });
        const e = await evaluateOption(base, { narrate: false }, deps({ chain: closed }));
        expect(e.quote).toMatchObject({ mid: 6.5, usedFrom: "last", live: false });
        expect(e.notes[0]).toContain("last trade price");
        expect(e.checks.find((c) => c.id === "liquidity")?.tone).toBe("caution");
        expect(e.checks.find((c) => c.id === "openInterest")).toMatchObject({ tone: "caution" });
        expect(e.checks.find((c) => c.id === "openInterest")?.detail).toContain("900 contracts traded today");
    });

    it("solves the volatility itself when the data source's figure is junk, and falls back to recent movement as a last resort", async () => {
        const junk = chain({ calls: [row(100, { impliedVolatility: 0.00001 })] });
        const solved = await evaluateOption(base, { narrate: false }, deps({ chain: junk }));
        expect(solved.quote.ivFrom).toBe("solved");
        expect(solved.quote.iv).toBeGreaterThan(0.1);
        const absurd = chain({ calls: [row(100, { impliedVolatility: 0, bid: 0, ask: 0, lastPrice: 400 })] });
        const fallback = await evaluateOption(base, { narrate: false }, deps({ chain: absurd }));
        expect(fallback.quote.ivFrom).toBe("realised");
        expect(fallback.notes.join(" ")).toContain("recent actual volatility");
    });

    it("refuses a strike or date that does not exist and names the choices", async () => {
        await expect(evaluateOption({ ...base, strike: 101 }, {}, deps())).rejects.toMatchObject({ status: 400, message: expect.stringContaining("Nearby strikes: 90, 100, 110."), choices: expect.any(Array) });
        await expect(evaluateOption({ ...base, expiry: "2027-03-01" }, {}, deps())).rejects.toMatchObject({ status: 400, choices: ["2027-01-15", "2027-02-19"] });
        await expect(evaluateOption(base, {}, { ...deps(), now: () => Date.parse("2027-02-01T00:00:00Z") })).rejects.toBeInstanceOf(EvalError);
        await expect(evaluateOption(base, {}, deps({ chain: chain({ calls: [row(100, { bid: null, ask: null, lastPrice: null })] }) }))).rejects.toMatchObject({ status: 422 });
    });

    it("flags earnings before expiry and a dividend that could trigger early assignment", async () => {
        const e = await evaluateOption(base, { narrate: false }, deps({ ctx: ctx({ earningsAt: Date.parse("2027-01-05T21:00:00Z") }) }));
        expect(e.market.earningsInside).toBe(true);
        expect(e.checks.find((c) => c.id === "earnings")).toMatchObject({ tone: "caution" });
        const short = await evaluateOption({ ...base, side: "sell", strike: 90 }, { narrate: false }, deps({ ctx: ctx({ exDividend: Date.parse("2026-12-20T00:00:00Z") }) }));
        expect(short.market.exDividendInside).toBe(true);
        expect(short.checks.find((c) => c.id === "dividend")).toMatchObject({ tone: "caution" });
    });

    it("adds the written read, or reports why it is missing without losing the numbers", async () => {
        const seen: unknown[] = [];
        const ok = await evaluateOption(base, {}, deps({ narrate: async (f) => { seen.push(f); return { summary: "Plain.", worksIf: [], risks: [], alternatives: [], askYourself: [] }; } }));
        expect(ok.commentary?.summary).toBe("Plain.");
        const facts = seen[0] as { position: string; ruleChecks: string[]; maxGain: string };
        expect(facts.position).toBe("buy 1 XYZ 2027-01-15 $100 call");
        expect(facts.maxGain).toBe("unlimited");
        expect(facts.ruleChecks.length).toBeGreaterThan(5);
        const down = await evaluateOption(base, {}, deps({ narrate: async () => { throw new Error("gateway down"); } }));
        expect(down.commentary).toBeNull();
        expect(down.commentaryError).toBe("gateway down");
        expect(down.checks.length).toBeGreaterThan(5);
    });
});

describe("rule checks", () => {
    const quiet = { side: "buy" as const, type: "call" as const, dte: 60, spreadPct: 0.02, live: true, openInterest: 1000, volume: 100, moveRatio: 0.4, probProfit: 0.55, ivToHv30: 0.8, delta: 0.5, thetaPctPerDay: 0.004, earningsInside: false, exDividendInside: false, itm: false, maxLoss: 500, premiumTotal: 500 };
    const tone = (a: Partial<typeof quiet>, id: string) => runChecks({ ...quiet, ...a }).find((c) => c.id === id)?.tone;

    it("rates a buyer's liquidity, time, breakeven, chance, price and decay", () => {
        expect(tone({}, "liquidity")).toBe("good");
        expect(tone({ spreadPct: 0.25 }, "liquidity")).toBe("danger");
        expect(tone({ live: true, spreadPct: null }, "liquidity")).toBe("danger");
        expect(tone({ dte: 10 }, "time")).toBe("danger");
        expect(tone({ dte: 20 }, "time")).toBe("caution");
        expect(tone({ moveRatio: 1.8 }, "breakeven")).toBe("danger");
        expect(tone({ probProfit: 0.1 }, "probability")).toBe("danger");
        expect(tone({ ivToHv30: 1.7 }, "iv")).toBe("danger");
        expect(tone({ thetaPctPerDay: 0.05 }, "decay")).toBe("danger");
        expect(tone({ delta: 0.05 }, "lottery")).toBe("danger");
        expect(tone({ openInterest: 5, volume: 0 }, "openInterest")).toBe("danger");
    });

    it("reads the same numbers from the seller's side", () => {
        const s = { side: "sell" as const, moveRatio: 1.2, probProfit: 0.85, ivToHv30: 1.4, dte: 35 };
        expect(tone(s, "breakeven")).toBe("good");
        expect(tone(s, "probability")).toBe("good");
        expect(tone(s, "iv")).toBe("good");
        expect(tone(s, "time")).toBe("good");
        expect(tone({ ...s, moveRatio: 0.1, probProfit: 0.3 }, "breakeven")).toBe("danger");
        expect(tone({ ...s, probProfit: 0.3 }, "probability")).toBe("danger");
        expect(tone(s, "decay")).toBe("good");
    });

    it("summarises: mostly favorable, mixed, or unfavorable, and never rates a hard problem better than leaning unfavorable", () => {
        expect(overallOf(runChecks(quiet)).label).toBe("Mostly favorable");
        const bad = overallOf(runChecks({ ...quiet, spreadPct: 0.3, probProfit: 0.1, moveRatio: 2, dte: 5, ivToHv30: 2 }));
        expect(bad.tone).toBe("danger");
        expect(bad.counts.unfavorable).toBeGreaterThan(3);
        const hard = overallOf([{ id: "liquidity", label: "x", tone: "danger", detail: "" }, ...Array.from({ length: 6 }, (_, i) => ({ id: `g${i}`, label: "g", tone: "good" as const, detail: "" }))]);
        expect(hard.tone).toBe("caution");
    });
});

describe("the written read", () => {
    it("parses the model's JSON, tolerates fences, trims, and drops anything that tells the reader what to do", () => {
        const raw = "```json\n" + JSON.stringify({ summary: "The call costs $800. You should buy it now. It needs a 8% rise.", works_if: ["It rises.", "You should buy this."], risks: ["x".repeat(500)], alternatives: [], ask_yourself: ["Can I lose all of it?", "a", "b", "c"] }) + "\n```";
        const c = parseCommentary(raw);
        expect(c?.summary).toBe("The call costs $800. It needs a 8% rise.");
        expect(c?.worksIf).toEqual(["It rises."]);
        expect(c?.risks[0]).toHaveLength(220);
        expect(c?.askYourself).toHaveLength(3);
        expect(parseCommentary("no json here")).toBeNull();
        expect(parseCommentary('{"summary": ""}')).toBeNull();
        expect(parseCommentary("{broken")).toBeNull();
    });
});

describe("chain normalisation and expirations", () => {
    it("reads Yahoo's chain with Date values and gaps", () => {
        const c = normaliseChain({ quote: { regularMarketPrice: 351.19 }, expirationDates: [new Date("2027-01-15T00:00:00Z"), "2027-02-19T00:00:00.000Z", null], strikes: [340, 345, "x"], options: [{ calls: [{ strike: 350, bid: 1, ask: 2 }, { nope: 1 }], puts: [{ strike: 350 }] }] });
        expect(c.price).toBe(351.19);
        expect(c.expirations).toEqual(["2027-01-15", "2027-02-19"]);
        expect(c.strikes).toEqual([340, 345]);
        expect(c.calls).toHaveLength(1);
        expect(c.calls[0]).toMatchObject({ strike: 350, bid: 1, ask: 2, lastPrice: null });
        expect(normaliseChain(null)).toMatchObject({ price: null, expirations: [], calls: [] });
    });

    it("lists expirations, and the strikes for one date", async () => {
        expect(await listExpirations("XYZ", undefined, deps())).toMatchObject({ price: 100, expirations: ["2027-01-15", "2027-02-19"] });
        expect(await listExpirations("XYZ", "2027-01-15", deps())).toMatchObject({ date: "2027-01-15", strikes: [90, 100, 110] });
        await expect(listExpirations("XYZ", "2027-03-01", deps())).rejects.toMatchObject({ status: 400 });
    });
});

const app = createApp();

describe("option routes", () => {
    beforeEach(() => {
        redisState.reset();
        yahooState.reset();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    it("validates the query before doing any work", async () => {
        const get = async (q: string) => requestApp(app, { url: `/research/AAPL/option-eval?${q}` });
        expect((await get("strike=abc&expiry=2027-01-15")).status).toBe(400);
        expect((await get("strike=-5&expiry=2027-01-15")).status).toBe(400);
        expect((await get("strike=100&expiry=January")).status).toBe(400);
        expect((await get("strike=100&expiry=2027-01-15&qty=0")).status).toBe(400);
        expect((await get("strike=100&expiry=2027-01-15&qty=2.5")).status).toBe(400);
        expect((await get("strike=100&expiry=2027-01-15&type=straddle")).status).toBe(400);
        expect((await get("strike=100&expiry=2027-01-15&side=hold")).status).toBe(400);
        expect((await requestApp(app, { url: "/research/not%20ok!/option-eval?strike=1&expiry=2027-01-15" })).status).toBe(400);
        expect((await requestApp(app, { url: "/research/AAPL/option-expirations?date=soon" })).status).toBe(400);
    });

    it("runs a whole evaluation through the real chain service, a closed market and the language model", async () => {
        const expiry = new Date("2027-01-15T00:00:00Z");
        const chainFor = (date?: { date?: string }) => ({
            quote: { regularMarketPrice: 351.19 },
            expirationDates: [new Date("2026-12-04T00:00:00Z"), expiry],
            strikes: [345, 350, 355],
            options: date?.date ? [{ expirationDate: expiry, calls: [{ contractSymbol: "AAPL270115C00350000", strike: 350, lastPrice: 12.5, bid: 0, ask: 0, volume: 1318, openInterest: 0, impliedVolatility: 0.00001 }], puts: [] }] : [],
        });
        yahooState.setResult("options", (_s: unknown, q: unknown) => chainFor(q as { date?: string }));
        yahooState.setResult("quoteSummary", { summaryDetail: { dividendYield: 0.003, fiftyTwoWeekHigh: 360, fiftyTwoWeekLow: 243 }, price: { longName: "Apple Inc." } });
        yahooState.setResult("chart", { quotes: Array.from({ length: 200 }, (_, i) => ({ date: new Date(2026, 0, 1 + i), close: 300 + Math.sin(i / 5) * 10 })) });
        installFetch((url) => {
            if (url.includes("/chat/completions")) {
                return jsonResponse({ choices: [{ message: { content: '{"summary":"A $350 call costs $1,250.","works_if":["AAPL rises past $362.50."],"risks":["Time decay."],"alternatives":[],"ask_yourself":["Can I lose $1,250?"]}' } }] });
            }
            throw new Error(`unexpected fetch ${url}`);
        });
        const res = await requestApp(app, { url: "/research/aapl/option-eval?type=call&side=buy&strike=350&expiry=2027-01-15" });
        expect(res.status).toBe(200);
        const body = res.body as { symbol: string; quote: { live: boolean; usedFrom: string; ivFrom: string }; money: { premiumTotal: number }; commentary: { summary: string }; overall: { label: string }; checks: unknown[] };
        expect(body.symbol).toBe("AAPL");
        expect(body.quote).toMatchObject({ live: false, usedFrom: "last", ivFrom: "solved" });
        expect(body.money.premiumTotal).toBe(1250);
        expect(body.commentary.summary).toBe("A $350 call costs $1,250.");
        expect(body.checks.length).toBeGreaterThan(5);
        const skipped = await requestApp(app, { url: "/research/AAPL/option-eval?strike=350&expiry=2027-01-15&narrate=0" });
        expect((skipped.body as { commentary: unknown }).commentary).toBeNull();
        const missing = await requestApp(app, { url: "/research/AAPL/option-eval?strike=351&expiry=2027-01-15&narrate=0" });
        expect(missing.status).toBe(400);
        expect((missing.body as { error: string; choices: number[] }).choices).toEqual([350]);
        const ex = await requestApp(app, { url: "/research/AAPL/option-expirations?date=2027-01-15" });
        expect(ex.body).toMatchObject({ date: "2027-01-15", strikes: [350] });
    });

    it("is in the OpenAPI list for graph-api", () => {
        const paths = Object.keys(openApiSpec.paths);
        expect(paths).toContain("/research/{symbol}/option-eval");
        expect(paths).toContain("/research/{symbol}/option-expirations");
    });
});
