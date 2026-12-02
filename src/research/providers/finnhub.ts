import { asNumber, asRecord } from "../../lib/cacheBase";
import { config } from "../../config";
import { getJson } from "../http";
import type { Fact, Provider, Unit } from "../types";

const BASE = "https://finnhub.io/api/v1";

/** Finnhub reports market cap in millions and yields in percent; this converts to the shared units. */
export function finnhubFacts(symbol: string, parts: { quote?: unknown; profile?: unknown; metric?: unknown; reco?: unknown }): Fact[] {
    const quote = asRecord(parts.quote) ?? {};
    const profile = asRecord(parts.profile) ?? {};
    const metric = asRecord(asRecord(parts.metric)?.metric) ?? {};
    const reco = Array.isArray(parts.reco) ? (asRecord(parts.reco[0]) ?? {}) : {};
    const url = `https://finnhub.io/quote/${symbol}`;
    const out: Fact[] = [];
    const add = (field: string, label: string, value: unknown, unit: Unit, period = "now", scale = 1) => {
        const v = unit === "text" ? (typeof value === "string" && value.trim() ? value.trim() : null) : asNumber(value);
        if (v !== null) {
            out.push({ field, label, value: typeof v === "number" ? v * scale : v, unit, source: "finnhub", period, url });
        }
    };
    add("name", "Name", profile.name, "text");
    add("exchange", "Exchange", profile.exchange, "text");
    add("industry", "Industry", profile.finnhubIndustry, "text");
    add("website", "Website", profile.weburl, "text");
    add("price", "Price", quote.c, "usd");
    add("market_cap", "Market cap", profile.marketCapitalization, "usd", "now", 1_000_000);
    add("shares_outstanding", "Shares outstanding", profile.shareOutstanding, "shares", "now", 1_000_000);
    add("high_52w", "52-week high", metric["52WeekHigh"], "usd");
    add("low_52w", "52-week low", metric["52WeekLow"], "usd");
    add("beta", "Beta", metric.beta, "ratio");
    add("pe_trailing", "P/E (trailing)", metric.peTTM, "ratio");
    add("eps_ttm", "EPS (trailing)", metric.epsTTM, "usd", "TTM");
    add("price_to_book", "Price to book", metric.pbQuarterly, "ratio");
    add("dividend_yield", "Dividend yield", metric.dividendYieldIndicatedAnnual, "pct");
    add("gross_margin", "Gross margin", metric.grossMarginTTM, "pct", "TTM");
    add("operating_margin", "Operating margin", metric.operatingMarginTTM, "pct", "TTM");
    add("profit_margin", "Profit margin", metric.netProfitMarginTTM, "pct", "TTM");
    add("roe", "Return on equity", metric.roeTTM, "pct", "TTM");
    const votes = ["strongBuy", "buy", "hold", "sell", "strongSell"].map((k) => asNumber(reco[k]) ?? 0);
    const total = votes.reduce((a, b) => a + b, 0);
    if (total > 0) {
        add("analyst_count", "Analysts covering", total, "number");
    }
    return out;
}

export const finnhubProvider: Provider = {
    id: "finnhub",
    label: "Finnhub",
    enabled: () => Boolean(config.finnhubApiKey),
    disabledReason: () => "Set FINNHUB_API_KEY to turn this source on (free keys exist).",
    async fetch(symbol) {
        const key = encodeURIComponent(config.finnhubApiKey ?? "");
        const s = encodeURIComponent(symbol);
        const ua = "stock-api-research (self-hosted)";
        const [quote, profile, metric, reco] = await Promise.all([
            getJson(`${BASE}/quote?symbol=${s}&token=${key}`, ua),
            getJson(`${BASE}/stock/profile2?symbol=${s}&token=${key}`, ua),
            getJson(`${BASE}/stock/metric?symbol=${s}&metric=all&token=${key}`, ua),
            getJson(`${BASE}/stock/recommendation?symbol=${s}&token=${key}`, ua),
        ]);
        return finnhubFacts(symbol, { quote, profile, metric, reco });
    },
};
