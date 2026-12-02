import { asArray, asNumber, asRecord } from "../../lib/cacheBase";
import { config } from "../../config";
import { getJson } from "../http";
import type { FilingRef, Fact, Provider, Unit } from "../types";

const DATA = "https://data.sec.gov";
const SEARCH = "https://efts.sec.gov/LATEST/search-index";
const DAY = 86_400_000;

export interface Company {
    cik: string;
    name: string;
}

/** Ticker to CIK through EDGAR's own name search. The entity reads `Apple Inc. (AAPL)`; pick the one that lists the ticker. */
export async function lookupCompany(symbol: string): Promise<Company | null> {
    const body = asRecord(await getJson(`${SEARCH}?keysTyped=${encodeURIComponent(symbol)}`, config.secUserAgent));
    const hits = asArray(asRecord(body?.hits)?.hits);
    for (const h of hits) {
        const hit = asRecord(h);
        const entity = String(asRecord(hit?._source)?.entity ?? "");
        const tickers = /\(([^)]*)\)\s*$/.exec(entity)?.[1].split(/[,\s]+/).map((t) => t.toUpperCase()) ?? [];
        if (hit && tickers.includes(symbol.toUpperCase())) {
            return { cik: String(hit._id).padStart(10, "0"), name: entity.replace(/\s*\([^)]*\)\s*$/, "") };
        }
    }
    return null;
}

interface Entry {
    start?: string;
    end: string;
    val: number;
    accn: string;
    fy?: number;
    fp?: string;
    form: string;
    filed: string;
}

function entries(facts: Record<string, unknown>, ns: string, concept: string, unit: string): Entry[] {
    const c = asRecord(asRecord(asRecord(facts[ns])?.[concept])?.units);
    return asArray(c?.[unit]).flatMap((e) => {
        const r = asRecord(e);
        return r && typeof r.end === "string" && asNumber(r.val) !== null && typeof r.accn === "string"
            ? [{ start: typeof r.start === "string" ? r.start : undefined, end: r.end, val: r.val as number, accn: r.accn, fy: asNumber(r.fy) ?? undefined, fp: typeof r.fp === "string" ? r.fp : undefined, form: String(r.form ?? ""), filed: String(r.filed ?? "") }]
            : [];
    });
}

const days = (a: string, b: string): number => (Date.parse(b) - Date.parse(a)) / DAY;

/** The most recent full-year figure from a 10-K (duration concepts must span about a year), plus the year before it. */
function latestAnnual(list: Entry[], duration: boolean): { cur: Entry; prev?: Entry } | null {
    const annual = list.filter((e) => e.form === "10-K" && e.fp === "FY" && (!duration || (e.start !== undefined && days(e.start, e.end) > 330 && days(e.start, e.end) < 400)));
    if (annual.length === 0) {
        return null;
    }
    annual.sort((a, b) => b.end.localeCompare(a.end) || b.filed.localeCompare(a.filed));
    const cur = annual[0];
    const prev = annual.find((e) => days(e.end, cur.end) > 330 && days(e.end, cur.end) < 400);
    return { cur, prev };
}

const filingUrl = (cik: string, accn: string): string => `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accn.replace(/-/g, "")}/`;

interface Concept {
    field: string;
    label: string;
    unit: Unit;
    sec: string;
    names: string[];
    duration: boolean;
}

const CONCEPTS: Concept[] = [
    { field: "revenue_fy", label: "Revenue", unit: "usd", sec: "USD", duration: true, names: ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "SalesRevenueNet", "RevenueFromContractWithCustomerIncludingAssessedTax"] },
    { field: "net_income_fy", label: "Net income", unit: "usd", sec: "USD", duration: true, names: ["NetIncomeLoss", "ProfitLoss"] },
    { field: "operating_income_fy", label: "Operating income", unit: "usd", sec: "USD", duration: true, names: ["OperatingIncomeLoss"] },
    { field: "eps_diluted_fy", label: "EPS (diluted)", unit: "usd", sec: "USD/shares", duration: true, names: ["EarningsPerShareDiluted"] },
    { field: "total_assets", label: "Total assets", unit: "usd", sec: "USD", duration: false, names: ["Assets"] },
    { field: "total_liabilities", label: "Total liabilities", unit: "usd", sec: "USD", duration: false, names: ["Liabilities"] },
    { field: "equity", label: "Shareholders' equity", unit: "usd", sec: "USD", duration: false, names: ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"] },
    { field: "cash", label: "Cash and equivalents", unit: "usd", sec: "USD", duration: false, names: ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"] },
    { field: "long_term_debt", label: "Long-term debt", unit: "usd", sec: "USD", duration: false, names: ["LongTermDebtNoncurrent", "LongTermDebt"] },
];

/** What the company itself filed, from SEC's XBRL company facts. Pure: takes the parsed JSON. */
export function secFacts(company: Company, raw: unknown): Fact[] {
    const facts = asRecord(asRecord(raw)?.facts) ?? {};
    const out: Fact[] = [{ field: "name", label: "Name", value: company.name, unit: "text", source: "sec", period: "now", url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${company.cik}&type=10-K` }];
    for (const c of CONCEPTS) {
        // Different companies tag the same line under different names: use the name with the newest year.
        const picks = c.names.flatMap((n) => {
            const a = latestAnnual(entries(facts, "us-gaap", n, c.sec), c.duration);
            return a ? [a] : [];
        });
        picks.sort((a, b) => b.cur.end.localeCompare(a.cur.end));
        const pick = picks[0];
        if (!pick) {
            continue;
        }
        const { cur, prev } = pick;
        const period = `FY${cur.fy ?? cur.end.slice(0, 4)} (ended ${cur.end})`;
        out.push({ field: c.field, label: c.label, value: cur.val, unit: c.unit, source: "sec", period, asOf: cur.end, url: filingUrl(company.cik, cur.accn) });
        if (c.field === "revenue_fy" && prev && prev.val !== 0) {
            out.push({ field: "revenue_growth_fy", label: "Revenue growth", value: (100 * (cur.val - prev.val)) / Math.abs(prev.val), unit: "pct", source: "sec", period, asOf: cur.end, url: filingUrl(company.cik, cur.accn) });
        }
    }
    const shares = entries(facts, "dei", "EntityCommonStockSharesOutstanding", "shares").sort((a, b) => b.end.localeCompare(a.end) || b.filed.localeCompare(a.filed));
    if (shares[0]) {
        out.push({ field: "shares_outstanding", label: "Shares outstanding", value: shares[0].val, unit: "shares", source: "sec", period: "cover page", asOf: shares[0].end, url: filingUrl(company.cik, shares[0].accn) });
    }
    return out;
}

/** The recent filings list, newest first, limited to the forms a person reads. */
export function filingList(company: Company, raw: unknown, forms = ["10-K", "10-Q", "8-K", "DEF 14A", "20-F", "6-K", "S-1"], limit = 25): (FilingRef & { document: string })[] {
    const r = asRecord(asRecord(asRecord(raw)?.filings)?.recent) ?? {};
    const col = (k: string): unknown[] => asArray(r[k]);
    const out: (FilingRef & { document: string })[] = [];
    col("form").forEach((f, i) => {
        if (typeof f === "string" && forms.includes(f) && out.length < limit) {
            const accession = String(col("accessionNumber")[i]);
            const document = String(col("primaryDocument")[i] ?? "");
            out.push({ form: f, filed: String(col("filingDate")[i]), period: String(col("reportDate")[i] ?? "") || undefined, accession, document, url: `${filingUrl(company.cik, accession)}${document}` });
        }
    });
    return out;
}

export async function fetchCompanyFacts(company: Company): Promise<unknown> {
    return getJson(`${DATA}/api/xbrl/companyfacts/CIK${company.cik}.json`, config.secUserAgent, 45000);
}

export async function fetchSubmissions(company: Company): Promise<unknown> {
    return getJson(`${DATA}/submissions/CIK${company.cik}.json`, config.secUserAgent);
}

export const secProvider: Provider = {
    id: "sec",
    label: "SEC EDGAR",
    enabled: () => true,
    disabledReason: () => "",
    async fetch(symbol) {
        const company = await lookupCompany(symbol);
        if (!company) {
            return [];
        }
        return secFacts(company, await fetchCompanyFacts(company));
    },
};
