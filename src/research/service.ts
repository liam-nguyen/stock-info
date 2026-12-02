import { asArray, asRecord } from "../lib/cacheBase";
import { config } from "../config";
import { YahooFinanceService } from "../services/YahooFinanceService";
import { curate } from "./curate";
import { highlights, type Highlight } from "./guide";
import { loadTenK, passagesFromSections, passagesOf, searchPassages, ITEM_ORDER, ITEM_TITLES, QITEM_ORDER, QITEM_TITLES, type TenK } from "./filings";
import { getStore } from "../watch/store";
import { fetchSubmissions, filingList, lookupCompany, secProvider, type Company } from "./providers/edgar";
import { finnhubProvider } from "./providers/finnhub";
import { yahooProvider } from "./providers/yahoo";
import { cached } from "./store";
import type { CuratedSection, Fact, Passage, Provider, SourceReport } from "./types";

/** Add a provider here and it shows up in the raw view, the dashboard rules and the source list. */
export const PROVIDERS: Provider[] = [yahooProvider, secProvider, finnhubProvider];

/** Bump when the facts a provider returns change shape or grow, so cached facts from the old code are not served. */
const CACHE_VERSION = "v2";
const key = (kind: string, symbol: string): string => `stock-api:research:${CACHE_VERSION}:${kind}:${symbol}`;
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function report(p: Provider, symbol: string, force = false): Promise<SourceReport> {
    if (!p.enabled()) {
        return { id: p.id, label: p.label, status: "skipped", error: p.disabledReason(), fetchedAt: Date.now(), facts: [] };
    }
    try {
        const c = await cached<Fact[]>(key(p.id, symbol), config.researchFactsTtlSeconds, () => p.fetch(symbol), { force });
        return { id: p.id, label: p.label, status: "ok", fetchedAt: c.fetchedAt, stale: c.stale || undefined, facts: c.value };
    } catch (error) {
        return { id: p.id, label: p.label, status: "error", error: message(error), fetchedAt: Date.now(), facts: [] };
    }
}

/** Every source, side by side, nothing merged. One source failing never fails the rest. */
export async function getSources(symbol: string): Promise<SourceReport[]> {
    return Promise.all(PROVIDERS.map((p) => report(p, symbol)));
}

/** Fetch the named sources again now, ignoring the cache (the watchlist scheduler's refresh). */
export async function refreshSources(symbol: string, ids?: string[]): Promise<SourceReport[]> {
    return Promise.all(PROVIDERS.map((p) => (!ids || ids.includes(p.id) ? report(p, symbol, true) : report(p, symbol))));
}

export interface Dashboard {
    symbol: string;
    name: string | null;
    asOf: number;
    sources: { id: string; label: string; status: SourceReport["status"]; error?: string; stale?: boolean; facts: number }[];
    /** Key statistics as cards, each with a plain-language verdict and what the number means (for people learning). */
    highlights: Highlight[];
    sections: CuratedSection[];
    disagreements: number;
}

export async function getDashboard(symbol: string): Promise<Dashboard> {
    const sources = await getSources(symbol);
    const sections = curate(sources.flatMap((s) => s.facts));
    const items = sections.flatMap((s) => s.items);
    return {
        symbol,
        name: (items.find((i) => i.field === "name")?.value as string | undefined) ?? null,
        asOf: Date.now(),
        sources: sources.map((s) => ({ id: s.id, label: s.label, status: s.status, error: s.error, stale: s.stale, facts: s.facts.length })),
        highlights: highlights(items),
        sections,
        disagreements: items.filter((i) => i.agreement === "differs").length,
    };
}

export async function company(symbol: string): Promise<Company> {
    const c = await cached<Company | null>(key("cik", symbol), 60 * 60 * 24 * 30, () => lookupCompany(symbol));
    if (!c.value) {
        throw new Error(`SEC has no company filed under ${symbol}`);
    }
    return c.value;
}

export async function getFilings(symbol: string) {
    const co = await company(symbol);
    const sub = await cached<unknown>(key("submissions", symbol), config.researchFactsTtlSeconds, () => fetchSubmissions(co));
    return { symbol, company: co.name, filings: filingList(co, sub.value), stale: sub.stale || undefined };
}

async function latestTenK(symbol: string): Promise<TenK> {
    const { filings } = await getFilings(symbol);
    const f = filings.find((x) => x.form === "10-K" || x.form === "20-F");
    if (!f) {
        throw new Error(`No annual report found for ${symbol}`);
    }
    const c = await cached<TenK>(key("10k", `${symbol}:${f.accession}`), config.researchFilingTtlSeconds, () => loadTenK(f));
    return c.value;
}

/** The annual report's Items. Without `section` it lists them with sizes; with one it returns that Item's text. */
export async function getTenK(symbol: string, section?: string) {
    const k = await latestTenK(symbol);
    const sections = ITEM_ORDER.filter((item) => k.sections[item]).map((item) => ({ item, title: ITEM_TITLES[item] ?? "", chars: k.sections[item].length }));
    if (!section) {
        return { symbol, form: k.form, filed: k.filed, period: k.period, url: k.url, sections };
    }
    const text = k.sections[section.toUpperCase()];
    if (!text) {
        throw new Error(`Item ${section} not found in this filing`);
    }
    return { symbol, form: k.form, filed: k.filed, period: k.period, url: k.url, sections, item: section.toUpperCase(), title: ITEM_TITLES[section.toUpperCase()] ?? "", text: text.slice(0, 120_000) };
}

export interface RawResult {
    symbol: string;
    q: string;
    facts: (Fact & { sourceLabel: string })[];
    passages: Passage[];
    sources: { id: string; label: string; status: SourceReport["status"]; error?: string }[];
    note?: string;
}

/**
 * The raw view: every fact from every source (filtered by the search text and source), and passages from the annual
 * report that match the text. Rows keep their source, so two sources reporting the same thing both show.
 */
export async function searchRaw(symbol: string, opts: { q?: string; source?: string; limit?: number }): Promise<RawResult> {
    const q = (opts.q ?? "").trim();
    const limit = Math.min(Math.max(opts.limit ?? 60, 1), 200);
    const sources = await getSources(symbol);
    const needle = q.toLowerCase();
    const facts = sources
        .filter((s) => !opts.source || s.id === opts.source)
        .flatMap((s) => s.facts.map((f) => ({ ...f, sourceLabel: s.label })))
        .filter((f) => !needle || [f.field, f.label, String(f.value ?? ""), f.period ?? ""].some((x) => x.toLowerCase().includes(needle)));
    let passages: Passage[] = [];
    let note: string | undefined;
    if (q && (!opts.source || opts.source === "sec")) {
        try {
            const kept = getStore().listReports(symbol);
            if (kept.length > 0) {
                // A bookmarked company: search every report we keep (both annual reports and the quarters), newest first.
                const all = kept.flatMap((m) => {
                    const r = getStore().getReport(m.accession);
                    const tenQ = m.form === "10-Q";
                    return r ? passagesFromSections(`${m.form} filed ${m.filed}`, m.url, r.sections, tenQ ? QITEM_ORDER : ITEM_ORDER, tenQ ? QITEM_TITLES : ITEM_TITLES) : [];
                });
                passages = searchPassages(all, q, 12);
            } else {
                passages = searchPassages(passagesOf(await latestTenK(symbol)), q, 12);
            }
        } catch (error) {
            note = `Annual report text unavailable: ${message(error)}`;
        }
    }
    return {
        symbol,
        q,
        facts: facts.slice(0, limit),
        passages,
        sources: sources.map((s) => ({ id: s.id, label: s.label, status: s.status, error: s.error })),
        note,
    };
}

const yahoo = new YahooFinanceService();

/** Name or ticker lookup for the search box. */
export async function searchSymbols(q: string): Promise<{ symbol: string; name: string; exchange: string }[]> {
    const body = asRecord(await yahoo.search(q));
    return asArray(body?.quotes).flatMap((x) => {
        const r = asRecord(x);
        return r && typeof r.symbol === "string" && (r.quoteType === "EQUITY" || r.quoteType === "ETF")
            ? [{ symbol: r.symbol, name: String(r.longname ?? r.shortname ?? ""), exchange: String(r.exchDisp ?? r.exchange ?? "") }]
            : [];
    });
}
