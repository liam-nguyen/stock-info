import { asArray, asNumber, asRecord } from "../../lib/cacheBase";
import { YahooFinanceService } from "../../services/YahooFinanceService";
import type { Fact, Provider, Unit } from "../types";

const yahoo = new YahooFinanceService();

function text(v: unknown): string | null {
    return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** Everything Yahoo says about the company, as separate facts (market data, valuation, TTM numbers, profile, analysts). */
export function yahooFacts(symbol: string, summary: unknown): Fact[] {
    const root = asRecord(summary) ?? {};
    const price = asRecord(root.price) ?? {};
    const detail = asRecord(root.summaryDetail) ?? {};
    const stats = asRecord(root.defaultKeyStatistics) ?? {};
    const fin = asRecord(root.financialData) ?? {};
    const prof = asRecord(root.assetProfile) ?? {};
    const url = `https://finance.yahoo.com/quote/${symbol}`;
    const out: Fact[] = [];
    const add = (field: string, label: string, value: unknown, unit: Unit, period = "now", scale = 1) => {
        const v = unit === "text" ? text(value) : asNumber(value);
        if (v !== null) {
            out.push({ field, label, value: typeof v === "number" ? v * scale : v, unit, source: "yahoo", period, url });
        }
    };
    add("name", "Name", price.longName ?? price.shortName, "text");
    add("exchange", "Exchange", price.exchangeName, "text");
    add("sector", "Sector", prof.sector, "text");
    add("industry", "Industry", prof.industry, "text");
    add("employees", "Employees", prof.fullTimeEmployees, "number");
    add("website", "Website", prof.website, "text");
    add("summary", "About", prof.longBusinessSummary, "text");
    add("price", "Price", price.regularMarketPrice, "usd");
    add("market_cap", "Market cap", price.marketCap ?? detail.marketCap, "usd");
    add("high_52w", "52-week high", detail.fiftyTwoWeekHigh, "usd");
    add("low_52w", "52-week low", detail.fiftyTwoWeekLow, "usd");
    add("beta", "Beta", detail.beta ?? stats.beta, "ratio");
    add("shares_outstanding", "Shares outstanding", stats.sharesOutstanding, "shares");
    add("pe_trailing", "P/E (trailing)", detail.trailingPE, "ratio");
    add("pe_forward", "P/E (forward)", detail.forwardPE ?? stats.forwardPE, "ratio");
    add("eps_ttm", "EPS (trailing)", stats.trailingEps, "usd", "TTM");
    add("price_to_book", "Price to book", stats.priceToBook, "ratio");
    add("price_to_sales", "Price to sales", detail.priceToSalesTrailing12Months, "ratio", "TTM");
    // summaryDetail.dividendYield is a fraction (0.0044); show percent.
    add("dividend_yield", "Dividend yield", detail.dividendYield, "pct", "now", 100);
    // PEG and PEGY. Yahoo publishes the PEG; the growth behind it is implied (P/E ÷ PEG). Without a PEG, fall back to the
    // analysts' next-year earnings growth. PEGY then adds the dividend yield to the growth.
    const pe = asNumber(detail.trailingPE);
    const yahooPeg = asNumber(stats.pegRatio ?? stats.trailingPegRatio);
    const nextYear = asArray(asRecord(root.earningsTrend)?.trend).map(asRecord).find((t) => t?.period === "+1y");
    const trendGrowth = asNumber(nextYear?.growth);
    const growthPct = pe !== null && pe > 0 && yahooPeg !== null && yahooPeg > 0 ? pe / yahooPeg : trendGrowth !== null ? trendGrowth * 100 : null;
    const yieldPct = (asNumber(detail.dividendYield) ?? 0) * 100;
    const derived = "derived from Yahoo";
    if (yahooPeg !== null) {
        add("peg", "PEG", yahooPeg, "ratio", "now");
    } else if (pe !== null && pe > 0 && growthPct !== null && growthPct > 0) {
        add("peg", "PEG", pe / growthPct, "ratio", derived);
    }
    if (pe !== null && pe > 0 && growthPct !== null && growthPct + yieldPct > 0) {
        add("pegy", "PEGY", pe / (growthPct + yieldPct), "ratio", derived);
    }
    add("revenue_ttm", "Revenue", fin.totalRevenue, "usd", "TTM");
    add("gross_margin", "Gross margin", fin.grossMargins, "pct", "TTM", 100);
    add("operating_margin", "Operating margin", fin.operatingMargins, "pct", "TTM", 100);
    add("profit_margin", "Profit margin", fin.profitMargins, "pct", "TTM", 100);
    add("free_cash_flow", "Free cash flow", fin.freeCashflow, "usd", "TTM");
    add("debt_to_equity", "Debt to equity", fin.debtToEquity, "ratio", "latest quarter", 0.01);
    add("roe", "Return on equity", fin.returnOnEquity, "pct", "TTM", 100);
    add("target_mean", "Analyst target (mean)", fin.targetMeanPrice, "usd");
    add("recommendation", "Analyst rating", fin.recommendationKey, "text");
    add("analyst_count", "Analysts covering", fin.numberOfAnalystOpinions, "number");
    return out;
}

export const yahooProvider: Provider = {
    id: "yahoo",
    label: "Yahoo Finance",
    enabled: () => true,
    disabledReason: () => "",
    async fetch(symbol) {
        return yahooFacts(symbol, await yahoo.quoteSummary(symbol, "all"));
    },
};
