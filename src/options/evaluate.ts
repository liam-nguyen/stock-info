import { asArray, asNumber, asRecord, toTimestampMs } from "../lib/cacheBase";
import { config } from "../config";
import { getDashboard } from "../research/service";
import { getHistory } from "../services/historyService";
import { getOptionsChain } from "../services/optionsService";
import { YahooFinanceService } from "../services/YahooFinanceService";
import { impliedVol, price as bsPrice, probAbove, realisedVol, type OptionType } from "./bs";
import { narrate as narrateWithLlm, type Commentary } from "./llm";

/**
 * Option evaluation: numbers first, rules second, words last.
 *  1. the contract (bid, ask, last, volume, open interest, implied volatility) from the Yahoo chain, and the stock's price;
 *  2. Black-Scholes numbers from the contract's implied volatility: breakeven, chance of profit, Greeks, the expected one-sigma move;
 *  3. rule checks (liquidity, time, breakeven against the expected move, implied against realised volatility, earnings, decay...) each good/fair/caution/danger;
 *  4. a written read from the LLM gateway that only explains those numbers. The rules and numbers stand on their own if the model is down.
 * This is education and risk screening: it never tells anyone to buy or sell, and it knows nothing about the user's money.
 */
export type Side = "buy" | "sell";
export type Tone = "good" | "fair" | "caution" | "danger" | "neutral";

export interface OptionInput {
    symbol: string;
    type: OptionType;
    side: Side;
    strike: number;
    /** YYYY-MM-DD */
    expiry: string;
    qty: number;
}

export class EvalError extends Error {
    constructor(
        readonly status: number,
        message: string,
        readonly choices?: unknown,
    ) {
        super(message);
    }
}

export interface ChainRow {
    contractSymbol?: string;
    strike: number;
    lastPrice: number | null;
    bid: number | null;
    ask: number | null;
    volume: number | null;
    openInterest: number | null;
    impliedVolatility: number | null;
}

export interface Chain {
    price: number | null;
    expirations: string[];
    strikes: number[];
    /** The chain for the requested date (empty when no date was asked for). */
    calls: ChainRow[];
    puts: ChainRow[];
}

export interface Context {
    name: string | null;
    earningsAt: number | null;
    exDividend: number | null;
    dividendYield: number | null;
    high52w: number | null;
    low52w: number | null;
    beta: number | null;
    stats: { label: string; value: number; tone: Tone; unit: string }[];
}

export interface Deps {
    getChain(symbol: string, date?: string): Promise<Chain>;
    getCloses(symbol: string): Promise<number[]>;
    getContext(symbol: string): Promise<Context>;
    narrate(facts: unknown): Promise<Commentary>;
    now(): number;
}

const day = (v: unknown): string | null => {
    const ms = toTimestampMs(v);
    return ms === null ? null : new Date(ms).toISOString().slice(0, 10);
};

const row = (o: unknown): ChainRow | null => {
    const r = asRecord(o);
    const strike = asNumber(r?.strike);
    return r && strike !== null
        ? { contractSymbol: typeof r.contractSymbol === "string" ? r.contractSymbol : undefined, strike, lastPrice: asNumber(r.lastPrice), bid: asNumber(r.bid), ask: asNumber(r.ask), volume: asNumber(r.volume), openInterest: asNumber(r.openInterest), impliedVolatility: asNumber(r.impliedVolatility) }
        : null;
};

/** Yahoo's chain payload (dates as Date or text, odd gaps) into the small shape the evaluation uses. */
export function normaliseChain(data: unknown): Chain {
    const d = asRecord(data) ?? {};
    const first = asRecord(asArray(d.options)[0]) ?? {};
    const rows = (v: unknown): ChainRow[] => asArray(v).map(row).filter((x): x is ChainRow => x !== null);
    return {
        price: asNumber(asRecord(d.quote)?.regularMarketPrice),
        expirations: asArray(d.expirationDates).map(day).filter((x): x is string => x !== null),
        strikes: asArray(d.strikes).map(asNumber).filter((x): x is number => x !== null),
        calls: rows(first.calls),
        puts: rows(first.puts),
    };
}

const yahoo = new YahooFinanceService();

const defaultDeps: Deps = {
    async getChain(symbol, date) {
        const r = await getOptionsChain(symbol, date ? { date } : undefined);
        if (r.status === "error" || r.data === undefined) {
            throw new EvalError(502, `No option chain from the data source: ${r.error ?? "unknown error"}`);
        }
        return normaliseChain(r.data);
    },
    async getCloses(symbol) {
        const r = await getHistory(symbol, "1y", "1d");
        return (r.history ?? []).map((b) => b.close).filter((c): c is number => typeof c === "number");
    },
    async getContext(symbol) {
        const root = asRecord(await yahoo.quoteSummary(symbol, ["summaryDetail", "calendarEvents"]).catch(() => null)) ?? {};
        const sd = asRecord(root.summaryDetail) ?? {};
        const now = Date.now();
        const dates = asArray(asRecord(asRecord(root.calendarEvents)?.earnings)?.earningsDate).map(toTimestampMs).filter((t): t is number => t !== null);
        const dash = await getDashboard(symbol).catch(() => null);
        return {
            name: dash?.name ?? null,
            earningsAt: dates.find((t) => t >= now - 86_400_000) ?? null,
            exDividend: toTimestampMs(sd.exDividendDate),
            dividendYield: asNumber(sd.dividendYield),
            high52w: asNumber(sd.fiftyTwoWeekHigh),
            low52w: asNumber(sd.fiftyTwoWeekLow),
            beta: asNumber(sd.beta),
            stats: (dash?.highlights ?? []).filter((h) => ["pe_trailing", "peg", "profit_margin", "revenue_growth_fy", "debt_to_equity"].includes(h.field)).map((h) => ({ label: h.label, value: h.value, tone: h.assessment.tone, unit: h.unit })),
        };
    },
    narrate: narrateWithLlm,
    now: () => Date.now(),
};

export interface Check {
    id: string;
    label: string;
    tone: Tone;
    detail: string;
}

const money = (n: number): string => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n: number, d = 0): string => `${(n * 100).toFixed(d)}%`;
const POINTS: Record<Tone, number> = { good: 2, fair: 1, neutral: 0, caution: -1, danger: -3 };

export interface OptionEval {
    symbol: string;
    name: string | null;
    asOf: number;
    position: { type: OptionType; side: Side; strike: number; expiry: string; qty: number; contractSymbol: string | null; dte: number };
    underlying: { price: number; high52w: number | null; low52w: number | null; beta: number | null };
    quote: { bid: number | null; ask: number | null; last: number | null; mid: number; usedFrom: "mid" | "last"; live: boolean; volume: number | null; openInterest: number | null; iv: number | null; ivFrom: "market" | "solved" | "realised" };
    money: { premiumPerShare: number; premiumTotal: number; atAsk: number | null; atBid: number | null; maxLoss: number | null; maxGain: number | null; breakeven: number; breakevenMovePct: number };
    greeks: { delta: number; positionDelta: number; gamma: number; thetaPerDay: number; positionThetaPerDay: number; vegaPer1Pct: number; probItm: number; probProfit: number };
    market: { expectedMove: { pct: number; low: number; high: number } | null; hv30: number | null; hv1y: number | null; ivToHv30: number | null; earningsAt: number | null; earningsInside: boolean; exDividend: number | null; exDividendInside: boolean };
    stock: { label: string; value: number; tone: Tone; unit: string }[];
    payoff: { price: number; pnl: number }[];
    checks: Check[];
    overall: { tone: Tone; label: string; counts: { favorable: number; mixed: number; unfavorable: number } };
    notes: string[];
    commentary: Commentary | null;
    commentaryError?: string;
    disclaimer: string;
}

export const DISCLAIMER = "Education and risk screening, not advice. It knows nothing about your money, goals or taxes, and it does not tell you to buy or sell. Options can lose their whole value.";

/** The rule checks. `buy` and `sell` read the same numbers from opposite sides. */
export function runChecks(a: {
    side: Side;
    type: OptionType;
    dte: number;
    spreadPct: number | null;
    live: boolean;
    openInterest: number | null;
    volume: number | null;
    moveRatio: number | null;
    probProfit: number;
    ivToHv30: number | null;
    delta: number;
    thetaPctPerDay: number;
    earningsInside: boolean;
    exDividendInside: boolean;
    itm: boolean;
    maxLoss: number | null;
    premiumTotal: number;
}): Check[] {
    const buy = a.side === "buy";
    const out: Check[] = [];
    const add = (id: string, label: string, tone: Tone, detail: string): void => {
        out.push({ id, label, tone, detail });
    };

    if (!a.live) {
        add("liquidity", "Trading cost (bid-ask gap)", "caution", "No live bid and ask right now (the market may be closed), so the real cost to trade is unknown. The last trade price was used.");
    } else if (a.spreadPct === null) {
        add("liquidity", "Trading cost (bid-ask gap)", "danger", "There is no usable bid or ask.");
    } else {
        const tone: Tone = a.spreadPct < 0.05 ? "good" : a.spreadPct < 0.1 ? "fair" : a.spreadPct < 0.2 ? "caution" : "danger";
        add("liquidity", "Trading cost (bid-ask gap)", tone, `The gap between buying and selling price is ${pct(a.spreadPct, 1)} of the option's price. ${tone === "good" ? "Tight: trading in and out costs little." : tone === "fair" ? "Acceptable." : "Wide: you lose a lot just by getting in and out."}`);
    }

    const oi = a.openInterest ?? 0;
    if (oi === 0 && (a.volume ?? 0) > 0) {
        // Yahoo reports open interest as 0 outside trading hours for contracts that did trade: unknown, not empty.
        add("openInterest", "Other traders (open interest)", "caution", `Open interest reads 0 right now (data sources often reset it overnight), but ${(a.volume ?? 0).toLocaleString("en-US")} contracts traded today, so someone is trading it. Check open interest again when the market is open.`);
    } else {
        const oiTone: Tone = oi >= 500 ? "good" : oi >= 100 ? "fair" : oi >= 10 ? "caution" : "danger";
        add("openInterest", "Other traders (open interest)", oiTone, `${oi.toLocaleString("en-US")} contracts are open${a.volume ? ` and ${a.volume.toLocaleString("en-US")} traded today` : ""}. ${oiTone === "good" || oiTone === "fair" ? "Enough people trade this contract to find a buyer or seller." : "Few people trade this contract, so it can be hard to exit at a fair price."}`);
    }

    const timeTone: Tone = buy ? (a.dte >= 60 ? "good" : a.dte >= 30 ? "fair" : a.dte >= 14 ? "caution" : "danger") : a.dte >= 21 && a.dte <= 60 ? "good" : a.dte > 60 ? "fair" : a.dte >= 7 ? "caution" : "danger";
    add("time", "Time left", timeTone, `${a.dte} day${a.dte === 1 ? "" : "s"} to expiry. ${buy ? (timeTone === "danger" || timeTone === "caution" ? "Little time for the stock to make the move, and the option loses value fastest near expiry." : "A reasonable amount of time for an idea to play out.") : timeTone === "good" ? "A common window for sellers: decay works for you without too much sudden risk." : timeTone === "danger" || timeTone === "caution" ? "Very short options can swing violently near expiry (gamma risk)." : "Longer: slower decay, and more time for things to go wrong."}`);

    if (a.moveRatio !== null) {
        const r = a.moveRatio;
        const tone: Tone = buy ? (r <= 0.5 ? "good" : r <= 1 ? "fair" : r <= 1.5 ? "caution" : "danger") : r >= 1 ? "good" : r >= 0.5 ? "fair" : r >= 0.25 ? "caution" : "danger";
        add("breakeven", buy ? "Move needed to break even" : "Cushion before you lose money", tone, `The stock has to ${buy ? "move" : "be beyond"} ${r.toFixed(2)}× the size of a typical move (one standard deviation) by expiry. ${buy ? (r <= 1 ? "That is within a normal swing." : "That is a bigger move than the options market expects.") : r >= 1 ? "The market expects the stock to stay inside that range most of the time." : "A normal swing could put you in the red."}`);
    }

    const pTone: Tone = buy ? (a.probProfit < 0.2 ? "danger" : a.probProfit < 0.35 ? "caution" : a.probProfit < 0.5 ? "fair" : "good") : a.probProfit >= 0.8 ? "good" : a.probProfit >= 0.65 ? "fair" : a.probProfit >= 0.5 ? "caution" : "danger";
    add("probability", "Chance of a profit at expiry", pTone, `About ${pct(a.probProfit)} by the model (it uses the option's own implied volatility, so treat it as a rough guide). ${buy && a.probProfit < 0.35 ? "Most outcomes lose money; the payoff comes from the few that win big." : sellTail(a)}`);

    if (a.ivToHv30 !== null) {
        const r = a.ivToHv30;
        const tone: Tone = buy ? (r <= 0.9 ? "good" : r <= 1.15 ? "fair" : r <= 1.5 ? "caution" : "danger") : r >= 1.3 ? "good" : r >= 1 ? "fair" : "caution";
        add("iv", "Price of the option vs actual movement", tone, `Implied volatility is ${r.toFixed(2)}× the stock's recent actual volatility. ${buy ? (r > 1.15 ? "You are paying extra for expected movement the stock has not recently shown." : "The option is not unusually expensive for how the stock has been moving.") : r >= 1 ? "Sellers are paid more than recent movement would justify." : "Sellers collect less than the stock's recent movement suggests."}`);
    }

    add("earnings", "Earnings before expiry", a.earningsInside ? "caution" : "good", a.earningsInside ? "An earnings report falls before expiry. Options usually lose a lot of their extra value right after the report (the \"volatility crush\"), even when the stock moves your way; a big gap can also hurt a seller." : "No earnings report before expiry.");

    if (buy) {
        const tone: Tone = a.thetaPctPerDay <= 0.005 ? "good" : a.thetaPctPerDay <= 0.015 ? "fair" : a.thetaPctPerDay <= 0.03 ? "caution" : "danger";
        add("decay", "Time decay", tone, `If nothing else changes the option loses about ${pct(a.thetaPctPerDay, 1)} of its value each day, and faster as expiry nears.`);
    } else {
        add("decay", "Time decay", "good", `Decay works for you: about ${pct(a.thetaPctPerDay, 1)} of the premium melts away each day if nothing else changes.`);
    }

    if (!buy && a.type === "call") {
        add("risk", "Worst case", "danger", "A short call without owning the shares has unlimited loss if the stock rises sharply, and your broker needs to approve it and hold margin.");
    } else if (!buy) {
        add("risk", "Worst case", "caution", `A short put can lose up to ${a.maxLoss === null ? "a large amount" : money(a.maxLoss)} if the stock falls to zero, and you may be forced to buy the shares at the strike.`);
    } else {
        add("risk", "Worst case", "neutral", `You can lose all of the ${money(a.premiumTotal)} you pay, and no more.`);
    }

    if (buy && Math.abs(a.delta) < 0.1) {
        add("lottery", "Far from the price", "danger", "The strike is far from the current price (delta under 0.10). These options usually expire worthless: closer to a lottery ticket than a bet.");
    } else if (!buy && a.type === "call" && a.exDividendInside && a.itm) {
        add("dividend", "Early assignment", "caution", "A dividend is paid before expiry and this call is in the money, so it can be exercised early against you.");
    }
    return out;
}

function sellTail(a: { side: Side; probProfit: number }): string {
    return a.side === "sell" ? "Selling wins often but loses big when it loses." : "";
}

export function overallOf(checks: Check[]): OptionEval["overall"] {
    const scored = checks.filter((c) => c.id !== "risk");
    const avg = scored.reduce((s, c) => s + POINTS[c.tone], 0) / Math.max(scored.length, 1);
    const hardNo = scored.some((c) => (c.id === "liquidity" || c.id === "probability" || c.id === "lottery") && c.tone === "danger");
    let tone: Tone = avg >= 1 ? "good" : avg >= 0 ? "fair" : avg >= -1 ? "caution" : "danger";
    if (hardNo && (tone === "good" || tone === "fair")) {
        tone = "caution";
    }
    const label = { good: "Mostly favorable", fair: "Mixed", caution: "Leaning unfavorable", danger: "Mostly unfavorable", neutral: "Mixed" }[tone];
    return {
        tone,
        label,
        counts: {
            favorable: scored.filter((c) => c.tone === "good" || c.tone === "fair").length,
            mixed: scored.filter((c) => c.tone === "neutral").length,
            unfavorable: scored.filter((c) => c.tone === "caution" || c.tone === "danger").length,
        },
    };
}

/** Which expirations exist (and, for one date, which strikes). Feeds the form on the page. */
export async function listExpirations(symbol: string, date?: string, deps: Pick<Deps, "getChain"> = defaultDeps) {
    const first = await deps.getChain(symbol);
    if (!date) {
        return { symbol, price: first.price, expirations: first.expirations };
    }
    if (!first.expirations.includes(date)) {
        throw new EvalError(400, `No options expire on ${date}.`, first.expirations);
    }
    const chain = await deps.getChain(symbol, date);
    const strikes = [...new Set([...chain.calls, ...chain.puts].map((r) => r.strike))].sort((a, b) => a - b);
    return { symbol, price: chain.price ?? first.price, expirations: first.expirations, date, strikes };
}

export async function evaluateOption(input: OptionInput, opts: { narrate?: boolean } = {}, deps: Deps = defaultDeps): Promise<OptionEval> {
    const now = deps.now();
    const { symbol, type, side, strike, expiry, qty } = input;
    const first = await deps.getChain(symbol);
    if (!first.expirations.includes(expiry)) {
        throw new EvalError(400, `No ${symbol} options expire on ${expiry}.`, first.expirations);
    }
    const chain = await deps.getChain(symbol, expiry);
    const S = chain.price ?? first.price;
    if (S === null) {
        throw new EvalError(502, "No current price for this stock.");
    }
    const contract = (type === "call" ? chain.calls : chain.puts).find((r) => Math.abs(r.strike - strike) < 0.005);
    if (!contract) {
        const all = [...new Set([...chain.calls, ...chain.puts].map((r) => r.strike))].sort((a, b) => Math.abs(a - strike) - Math.abs(b - strike)).slice(0, 8).sort((a, b) => a - b);
        throw new EvalError(400, `No ${type} at a $${strike} strike for ${expiry}. Nearby strikes: ${all.join(", ")}.`, all);
    }
    const expiryEnd = Date.parse(`${expiry}T21:00:00Z`);
    if (expiryEnd <= now) {
        throw new EvalError(400, "That expiration has already passed.");
    }
    const T = (expiryEnd - now) / (365 * 86_400_000);
    const dte = Math.max(1, Math.ceil((expiryEnd - now) / 86_400_000));

    const [closes, ctx] = await Promise.all([deps.getCloses(symbol).catch(() => [] as number[]), deps.getContext(symbol).catch(() => ({ name: null, earningsAt: null, exDividend: null, dividendYield: null, high52w: null, low52w: null, beta: null, stats: [] }) as Context)]);
    const hv30 = realisedVol(closes, 30);
    const hv1y = realisedVol(closes, 252);

    const bid = contract.bid && contract.bid > 0 ? contract.bid : null;
    const ask = contract.ask && contract.ask > 0 ? contract.ask : null;
    const live = bid !== null && ask !== null && ask >= bid;
    const notes: string[] = [];
    let mid: number;
    let usedFrom: "mid" | "last" = "mid";
    if (live) {
        mid = (bid + ask) / 2;
    } else if (contract.lastPrice && contract.lastPrice > 0) {
        mid = contract.lastPrice;
        usedFrom = "last";
        notes.push("There is no live bid and ask (the market is probably closed), so the last trade price is used. Check the live quote before trading.");
    } else {
        throw new EvalError(422, "This contract has no price (no bid, ask or last trade), so it cannot be evaluated.");
    }

    const r = config.riskFreeRate;
    const q = ctx.dividendYield ?? 0;
    let iv: number | null = contract.impliedVolatility !== null && contract.impliedVolatility > 0.03 && contract.impliedVolatility < 5 ? contract.impliedVolatility : null;
    let ivFrom: "market" | "solved" | "realised" = "market";
    if (iv === null) {
        iv = impliedVol(type, mid, S, strike, T, r, q);
        ivFrom = "solved";
    }
    if (iv === null && hv30 !== null) {
        iv = hv30;
        ivFrom = "realised";
        notes.push("The implied volatility could not be read from this contract, so the stock's recent actual volatility stands in for it. The model numbers are rougher.");
    }
    if (iv === null) {
        throw new EvalError(422, "Could not work out a volatility for this contract.");
    }

    const priced = bsPrice(type, S, strike, T, r, iv, q);
    const sign = side === "buy" ? 1 : -1;
    const long = side === "buy";
    const breakeven = type === "call" ? strike + mid : strike - mid;
    const above = probAbove(S, breakeven, T, r, iv, q);
    const probProfit = (type === "call") === long ? above : 1 - above;
    const probItm = type === "call" ? probAbove(S, strike, T, r, iv, q) : 1 - probAbove(S, strike, T, r, iv, q);
    const mult = 100 * qty;
    const premiumTotal = mid * mult;
    const maxGain = long ? (type === "call" ? null : (strike - mid) * mult) : premiumTotal;
    const maxLoss = long ? premiumTotal : type === "call" ? null : (strike - mid) * mult;
    const expAbs = S * iv * Math.sqrt(T);
    const earningsInside = ctx.earningsAt !== null && ctx.earningsAt >= now - 3_600_000 && ctx.earningsAt <= expiryEnd;
    const exDividendInside = ctx.exDividend !== null && ctx.exDividend >= now && ctx.exDividend <= expiryEnd;
    const itm = type === "call" ? S > strike : S < strike;
    const spreadPct = live ? (ask - bid) / mid : null;
    const thetaPctPerDay = mid > 0 ? Math.abs(priced.thetaPerDay) / mid : 0;

    const checks = runChecks({
        side, type, dte, spreadPct, live, openInterest: contract.openInterest, volume: contract.volume,
        moveRatio: expAbs > 0 ? Math.abs(breakeven - S) / expAbs : null, probProfit, ivToHv30: hv30 ? iv / hv30 : null,
        delta: priced.delta, thetaPctPerDay, earningsInside, exDividendInside, itm, maxLoss, premiumTotal,
    });

    const payoff: { price: number; pnl: number }[] = [];
    for (let i = -15; i <= 15; i++) {
        const p = Math.round(S * (1 + i * 0.02) * 100) / 100;
        const intrinsic = type === "call" ? Math.max(p - strike, 0) : Math.max(strike - p, 0);
        payoff.push({ price: p, pnl: Math.round(sign * (intrinsic - mid) * mult * 100) / 100 });
    }

    const result: OptionEval = {
        symbol,
        name: ctx.name,
        asOf: now,
        position: { type, side, strike, expiry, qty, contractSymbol: contract.contractSymbol ?? null, dte },
        underlying: { price: S, high52w: ctx.high52w, low52w: ctx.low52w, beta: ctx.beta },
        quote: { bid, ask, last: contract.lastPrice, mid, usedFrom, live, volume: contract.volume, openInterest: contract.openInterest, iv, ivFrom },
        money: { premiumPerShare: mid, premiumTotal, atAsk: ask !== null ? ask * mult : null, atBid: bid !== null ? bid * mult : null, maxLoss, maxGain, breakeven, breakevenMovePct: ((breakeven - S) / S) * 100 },
        greeks: { delta: priced.delta, positionDelta: priced.delta * mult * sign, gamma: priced.gamma, thetaPerDay: priced.thetaPerDay, positionThetaPerDay: priced.thetaPerDay * mult * sign, vegaPer1Pct: priced.vegaPer1Pct, probItm, probProfit },
        market: { expectedMove: { pct: iv * Math.sqrt(T), low: S - expAbs, high: S + expAbs }, hv30, hv1y, ivToHv30: hv30 ? iv / hv30 : null, earningsAt: ctx.earningsAt, earningsInside, exDividend: ctx.exDividend, exDividendInside },
        stock: ctx.stats,
        payoff,
        checks,
        overall: overallOf(checks),
        notes,
        commentary: null,
        disclaimer: DISCLAIMER,
    };

    if (opts.narrate !== false) {
        try {
            result.commentary = await deps.narrate({
                position: `${side} ${qty} ${symbol} ${expiry} $${strike} ${type}${qty === 1 ? "" : "s"}`,
                stockPrice: S, premiumPerShare: mid, premiumTotal, breakeven, breakevenMovePct: result.money.breakevenMovePct,
                daysToExpiry: dte, impliedVolatility: iv, recentActualVolatility30d: hv30, expectedOneSigmaMovePct: result.market.expectedMove?.pct ?? null,
                chanceOfProfitAtExpiry: probProfit, chanceInTheMoneyAtExpiry: probItm, delta: priced.delta, thetaPerDayPerShare: priced.thetaPerDay,
                maxLoss: maxLoss === null ? "unlimited" : maxLoss, maxGain: maxGain === null ? "unlimited" : maxGain,
                earningsBeforeExpiry: earningsInside, bidAskGapPct: spreadPct, openInterest: contract.openInterest,
                stockStats: ctx.stats.map((s) => `${s.label} ${s.value.toFixed(2)} (${s.tone})`),
                ruleChecks: checks.map((c) => `${c.label}: ${c.tone} - ${c.detail}`), overall: result.overall.label, notes,
            });
        } catch (error) {
            result.commentaryError = error instanceof Error ? error.message : String(error);
        }
    }
    return result;
}
