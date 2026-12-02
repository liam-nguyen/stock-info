import { ITEM_ORDER, ITEM_TITLES, QITEM_ORDER, QITEM_TITLES, loadSections } from "../research/filings";
import { fetchSubmissions, filingList } from "../research/providers/edgar";
import { company } from "../research/service";
import { pickReports } from "./reports";
import { getStore, type WatchStore } from "./store";

export interface SyncResult {
    added: string[];
    failed: string[];
    kept: number;
    /** Period end of the newest report we hold (feeds the filing schedule). */
    newestPeriod: string | null;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Bring the kept reports for one bookmarked symbol up to date with SEC EDGAR: list the filings, pick the wanted ones, fetch the ones
 * we do not hold, forget the ones no longer wanted. `announce` writes a feed line for each new report (off for the first fill).
 * SEC asks for no more than 10 requests a second; documents are fetched one at a time with a pause.
 */
export async function syncFilings(symbol: string, opts: { store?: WatchStore; now?: number; announce?: boolean; pauseMs?: number } = {}): Promise<SyncResult> {
    const store = opts.store ?? getStore();
    const now = opts.now ?? Date.now();
    const co = await company(symbol);
    const list = filingList(co, await fetchSubmissions(co), ["10-K", "10-Q"], 400);
    const wanted = pickReports(list);
    const added: string[] = [];
    const failed: string[] = [];
    for (const w of wanted) {
        if (store.hasReport(w.accession)) {
            store.setRole(w.accession, w.role);
            continue;
        }
        try {
            const sections = await loadSections(w.form, w.url);
            if (Object.keys(sections).length === 0) {
                throw new Error("no sections found in the document");
            }
            store.saveReport(
                { accession: w.accession, symbol, form: w.form, filed: w.filed, period: w.period ?? null, url: w.url, fetchedAt: Date.now(), role: w.role },
                sections,
                w.form === "10-Q" ? QITEM_TITLES : ITEM_TITLES,
                w.form === "10-Q" ? QITEM_ORDER : ITEM_ORDER,
            );
            added.push(w.accession);
            // Only a recent filing is news; older ones appear when the keep rule widens or a bookmark is first filled.
            if (opts.announce && Date.parse(w.filed) >= now - 14 * 86_400_000) {
                store.addEvent(symbol, "filing", `${w.form} filed ${w.filed}${w.period ? ` (period ending ${w.period})` : ""}`, now);
            }
        } catch (error) {
            failed.push(w.accession);
            store.addEvent(symbol, "error", `Could not read ${w.form} filed ${w.filed}: ${error instanceof Error ? error.message : String(error)}`, now);
        }
        await sleep(opts.pauseMs ?? 400);
    }
    store.dropReports(symbol, wanted.map((w) => w.accession));
    const kept = store.listReports(symbol);
    return { added, failed, kept: kept.length, newestPeriod: kept.map((r) => r.period).filter((p): p is string => Boolean(p)).sort().at(-1) ?? null };
}
