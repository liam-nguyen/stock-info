import { asArray, asRecord, toTimestampMs } from "../lib/cacheBase";
import { getDashboard, refreshSources } from "../research/service";
import { YahooFinanceService } from "../services/YahooFinanceService";
import { config } from "../config";
import { filingsPlan, nextFactsAt, nextQuoteAt } from "./policy";
import { getStore, type WatchRow, type WatchStore } from "./store";
import { syncFilings } from "./sync";

const yahoo = new YahooFinanceService();
const RETRY_MS = 10 * 60_000;
const MARKET_SOURCES = ["yahoo", "finnhub"];
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The next earnings date Yahoo lists (epoch ms), or null. */
export async function earningsDate(symbol: string, now: number): Promise<number | null> {
    try {
        const cal = asRecord(asRecord(await yahoo.quoteSummary(symbol, ["calendarEvents"]))?.calendarEvents);
        const dates = asArray(asRecord(cal?.earnings)?.earningsDate).map(toTimestampMs).filter((t): t is number => t !== null);
        return dates.find((t) => t >= now - 7 * 86_400_000) ?? dates[0] ?? null;
    } catch {
        return null;
    }
}

/** Record the dashboard's key numbers: the card values go on the bookmark, the numbers go into the history. */
async function record(symbol: string, store: WatchStore, now: number): Promise<void> {
    const dash = await getDashboard(symbol);
    const items = dash.sections.flatMap((s) => s.items);
    const price = items.find((i) => i.field === "price");
    const values: Record<string, number> = {};
    const tones: Record<string, string> = {};
    for (const h of dash.highlights) {
        values[h.field] = h.value;
        tones[h.field] = h.assessment.tone;
    }
    if (typeof price?.value === "number") {
        values.price = price.value;
    }
    store.addSnapshot(symbol, now, values);
    store.updateWatch(symbol, { name: dash.name ?? undefined, latest: { at: now, values, tones } });
}

/** Market data (Yahoo, Finnhub): fetched fresh, recorded, and scheduled by market hours. */
export async function refreshQuote(symbol: string, store: WatchStore = getStore(), now = Date.now()): Promise<void> {
    await refreshSources(symbol, MARKET_SOURCES);
    await record(symbol, store, now);
    store.updateWatch(symbol, { lastQuoteAt: now, nextQuoteAt: nextQuoteAt(now), lastError: null });
}

/** Everything including the SEC's filed numbers; also looks up the next earnings date. */
export async function refreshFacts(symbol: string, store: WatchStore = getStore(), now = Date.now()): Promise<void> {
    await refreshSources(symbol);
    const earningsAt = await earningsDate(symbol, now);
    await record(symbol, store, now);
    // Facts fetch every source, so the quote is as fresh as it gets too.
    store.updateWatch(symbol, { lastFactsAt: now, nextFactsAt: nextFactsAt(now), lastQuoteAt: now, nextQuoteAt: nextQuoteAt(now), earningsAt, lastError: null });
}

/** Look for new reports; the schedule tightens when one is likely. */
export async function refreshFilings(symbol: string, store: WatchStore = getStore(), now = Date.now()): Promise<void> {
    const before = store.getWatch(symbol);
    const result = await syncFilings(symbol, { store, now, announce: before?.lastFilingsAt != null });
    if (before?.lastFilingsAt == null && result.kept > 0) {
        store.addEvent(symbol, "info", `Kept ${result.kept} report${result.kept === 1 ? "" : "s"}: the last two annual reports and the quarterly reports of those years`, now);
    }
    if (result.added.length > 0) {
        // A new filing changes the SEC's filed numbers: refresh them now rather than tomorrow.
        await refreshSources(symbol, ["sec"]);
        await record(symbol, store, now);
    }
    const plan = filingsPlan(now, { earningsAt: store.getWatch(symbol)?.earningsAt ?? null, lastPeriodEnd: result.newestPeriod });
    store.updateWatch(symbol, { lastFilingsAt: now, nextFilingsAt: plan.nextAt, filingsReason: plan.reason, lastError: null });
}

export interface TickResult {
    ran: { symbol: string; job: "quote" | "facts" | "filings"; ok: boolean; error?: string }[];
}

async function job(symbol: string, kind: "quote" | "facts" | "filings", store: WatchStore, now: number, out: TickResult): Promise<void> {
    try {
        if (kind === "quote") {
            await refreshQuote(symbol, store, now);
        } else if (kind === "facts") {
            await refreshFacts(symbol, store, now);
        } else {
            await refreshFilings(symbol, store, now);
        }
        out.ran.push({ symbol, job: kind, ok: true });
    } catch (error) {
        const patch = kind === "quote" ? { nextQuoteAt: now + RETRY_MS } : kind === "facts" ? { nextFactsAt: now + RETRY_MS } : { nextFilingsAt: now + RETRY_MS };
        store.updateWatch(symbol, { ...patch, lastError: `${kind}: ${message(error)}` });
        out.ran.push({ symbol, job: kind, ok: false, error: message(error) });
    }
}

/** Run whatever is due. A failure delays only that job by ten minutes; the others carry on. */
export async function tick(now = Date.now(), store: WatchStore = getStore()): Promise<TickResult> {
    const out: TickResult = { ran: [] };
    for (const row of store.listWatch()) {
        // New filings first on a new bookmark's first pass (facts, then reports), so the page shows something right away.
        if (now >= row.nextFactsAt) {
            await job(row.symbol, "facts", store, now, out);
        } else if (now >= row.nextQuoteAt) {
            await job(row.symbol, "quote", store, now, out);
        }
        if (now >= row.nextFilingsAt) {
            await job(row.symbol, "filings", store, now, out);
        }
    }
    store.pruneSnapshots(now - 400 * 86_400_000);
    return out;
}

/** What is due for one symbol now (used by "refresh now": everything). */
export async function refreshAll(symbol: string, store: WatchStore = getStore(), now = Date.now()): Promise<TickResult> {
    const out: TickResult = { ran: [] };
    await job(symbol, "facts", store, now, out);
    await job(symbol, "filings", store, now, out);
    return out;
}

let timer: NodeJS.Timeout | null = null;
let busy = false;

export function startScheduler(): void {
    if (timer || !config.schedulerEnabled) {
        return;
    }
    timer = setInterval(() => {
        if (busy) {
            return;
        }
        busy = true;
        tick()
            .catch((error) => console.error("[stock-api] scheduler tick failed", error))
            .finally(() => {
                busy = false;
            });
    }, config.schedulerTickMs);
    timer.unref();
}

export function stopScheduler(): void {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}

export type { WatchRow };
