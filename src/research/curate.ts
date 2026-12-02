import type { Agreement, CuratedItem, CuratedSection, Fact, Unit } from "./types";

/**
 * How the dashboard picks ONE number when sources overlap (decided 2026-12-02):
 *
 * 1. Market data (price, valuation multiples, analyst views): Yahoo first, Finnhub second. They refresh within minutes.
 * 2. Filed numbers (revenue, income, assets, shares): SEC first. They are audited and exactly what the company reported.
 *    Yahoo/Finnhub only fill a gap, and their numbers cover a different period (TTM), so they get their own fields.
 * 3. Profile (name, sector, employees): SEC for the legal name, then Yahoo, then Finnhub.
 * 4. When two sources report the same field for the same period and differ by more than `tolerance`, the chosen value
 *    still follows the order above, but the card is marked "differs" and lists the other values, so nothing is hidden.
 *
 * The raw view never applies any of this.
 */
const MARKET = ["yahoo", "finnhub", "sec"];
const FILED = ["sec", "yahoo", "finnhub"];

interface FieldRule {
    section: string;
    order: string[];
    /** Relative difference above which two numbers count as different (text must match exactly, ignoring case). */
    tolerance?: number;
}

export const SECTIONS: { id: string; title: string }[] = [
    { id: "profile", title: "Company" },
    { id: "market", title: "Market" },
    { id: "valuation", title: "Valuation" },
    { id: "filed", title: "Latest annual report (10-K)" },
    { id: "quality", title: "Health and margins" },
    { id: "analysts", title: "Analysts" },
];

export const RULES: Record<string, FieldRule> = {
    name: { section: "profile", order: MARKET },
    exchange: { section: "profile", order: MARKET },
    sector: { section: "profile", order: MARKET },
    industry: { section: "profile", order: MARKET },
    employees: { section: "profile", order: MARKET, tolerance: 0.05 },
    website: { section: "profile", order: MARKET },
    summary: { section: "profile", order: MARKET },
    price: { section: "market", order: MARKET, tolerance: 0.01 },
    market_cap: { section: "market", order: MARKET, tolerance: 0.03 },
    high_52w: { section: "market", order: MARKET, tolerance: 0.02 },
    low_52w: { section: "market", order: MARKET, tolerance: 0.02 },
    beta: { section: "market", order: MARKET, tolerance: 0.1 },
    shares_outstanding: { section: "market", order: FILED, tolerance: 0.03 },
    pe_trailing: { section: "valuation", order: MARKET, tolerance: 0.05 },
    pe_forward: { section: "valuation", order: MARKET, tolerance: 0.05 },
    eps_ttm: { section: "valuation", order: MARKET, tolerance: 0.03 },
    price_to_book: { section: "valuation", order: MARKET, tolerance: 0.05 },
    price_to_sales: { section: "valuation", order: MARKET, tolerance: 0.05 },
    peg: { section: "valuation", order: MARKET, tolerance: 0.15 },
    pegy: { section: "valuation", order: MARKET, tolerance: 0.15 },
    dividend_yield: { section: "valuation", order: MARKET, tolerance: 0.1 },
    revenue_fy: { section: "filed", order: FILED, tolerance: 0.01 },
    revenue_growth_fy: { section: "filed", order: FILED, tolerance: 0.05 },
    net_income_fy: { section: "filed", order: FILED, tolerance: 0.01 },
    operating_income_fy: { section: "filed", order: FILED, tolerance: 0.01 },
    eps_diluted_fy: { section: "filed", order: FILED, tolerance: 0.01 },
    total_assets: { section: "filed", order: FILED, tolerance: 0.01 },
    total_liabilities: { section: "filed", order: FILED, tolerance: 0.01 },
    equity: { section: "filed", order: FILED, tolerance: 0.01 },
    cash: { section: "filed", order: FILED, tolerance: 0.01 },
    long_term_debt: { section: "filed", order: FILED, tolerance: 0.01 },
    revenue_ttm: { section: "quality", order: MARKET, tolerance: 0.02 },
    gross_margin: { section: "quality", order: MARKET, tolerance: 0.05 },
    operating_margin: { section: "quality", order: MARKET, tolerance: 0.05 },
    profit_margin: { section: "quality", order: MARKET, tolerance: 0.05 },
    free_cash_flow: { section: "quality", order: MARKET, tolerance: 0.05 },
    debt_to_equity: { section: "quality", order: MARKET, tolerance: 0.1 },
    roe: { section: "quality", order: MARKET, tolerance: 0.1 },
    target_mean: { section: "analysts", order: MARKET, tolerance: 0.05 },
    recommendation: { section: "analysts", order: MARKET },
    analyst_count: { section: "analysts", order: MARKET, tolerance: 0.2 },
};

const DEFAULT_TOLERANCE = 0.02;

function rank(order: string[], source: string): number {
    const i = order.indexOf(source);
    return i === -1 ? order.length : i;
}

function same(a: Fact["value"], b: Fact["value"], unit: Unit, tolerance: number): boolean {
    if (typeof a === "number" && typeof b === "number") {
        if (a === b) {
            return true;
        }
        const scale = Math.max(Math.abs(a), Math.abs(b));
        return scale === 0 ? true : Math.abs(a - b) / scale <= tolerance;
    }
    if (unit === "text" || typeof a === "string" || typeof b === "string") {
        return String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
    }
    return a === b;
}

/** One curated item per field: pick by the rule's source order, then say whether the other sources agree. */
export function curate(facts: Fact[]): CuratedSection[] {
    const byField = new Map<string, Fact[]>();
    for (const f of facts) {
        if (f.value === null || f.value === "" || !RULES[f.field]) {
            continue;
        }
        byField.set(f.field, [...(byField.get(f.field) ?? []), f]);
    }
    const sections = new Map<string, CuratedItem[]>(SECTIONS.map((s) => [s.id, []]));
    for (const [field, group] of byField) {
        const rule = RULES[field];
        const sorted = [...group].sort((a, b) => rank(rule.order, a.source) - rank(rule.order, b.source));
        const chosen = sorted[0];
        const rest = sorted.slice(1);
        // Fields already encode the period (revenue_fy vs revenue_ttm), so every other source's value for a field is comparable.
        const comparable = rest;
        const tolerance = rule.tolerance ?? DEFAULT_TOLERANCE;
        let agreement: Agreement = comparable.length === 0 ? "single" : "agree";
        if (comparable.some((o) => !same(chosen.value, o.value, chosen.unit, tolerance))) {
            agreement = "differs";
        }
        sections.get(rule.section)?.push({
            field,
            label: chosen.label,
            value: chosen.value,
            unit: chosen.unit,
            source: chosen.source,
            period: chosen.period,
            asOf: chosen.asOf,
            url: chosen.url,
            agreement,
            others: rest.map((o) => ({ source: o.source, value: o.value, period: o.period })),
        });
    }
    const order = Object.keys(RULES);
    return SECTIONS.map((s) => ({
        ...s,
        items: (sections.get(s.id) ?? []).sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field)),
    })).filter((s) => s.items.length > 0);
}
