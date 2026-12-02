import { Router } from "express";
import { getDashboard } from "../research/service";
import { refreshAll } from "../watch/scheduler";
import { getStore, type WatchRow } from "../watch/store";

const SYMBOL = /^[A-Z0-9.-]{1,10}$/;

export const watchlistRouter = Router();

/** A bookmark as the page needs it: the card numbers, what was kept, and when each kind of data is next fetched (with why). */
export function present(row: WatchRow) {
    const reports = getStore().listReports(row.symbol);
    const newest = reports[0];
    return {
        symbol: row.symbol,
        name: row.name,
        addedAt: row.addedAt,
        latest: row.latest,
        schedule: {
            quote: { last: row.lastQuoteAt, next: row.nextQuoteAt, rule: "Every 15 minutes while the US market is open, once after the close" },
            facts: { last: row.lastFactsAt, next: row.nextFactsAt, rule: "Every weekday morning (fundamentals, analysts, SEC filed numbers)" },
            filings: { last: row.lastFilingsAt, next: row.nextFilingsAt, rule: row.filingsReason ?? "Every 6 hours" },
        },
        earningsAt: row.earningsAt,
        lastError: row.lastError,
        reports: { count: reports.length, newest: newest ? { form: newest.form, filed: newest.filed, period: newest.period } : null },
    };
}

watchlistRouter.get("/", (_req, res) => {
    res.json({ items: getStore().listWatch().map(present) });
});

watchlistRouter.get("/events", (req, res) => {
    const limit = Number(req.query.limit);
    const symbol = typeof req.query.symbol === "string" && SYMBOL.test(req.query.symbol.toUpperCase()) ? req.query.symbol.toUpperCase() : undefined;
    res.json({ events: getStore().listEvents(Number.isFinite(limit) && limit > 0 ? Math.min(limit, 200) : 30, symbol) });
});

watchlistRouter.get("/:symbol/snapshots", (req, res) => {
    const symbol = String(req.params.symbol).toUpperCase();
    const days = Number(req.query.days);
    const since = Date.now() - (Number.isFinite(days) && days > 0 ? Math.min(days, 400) : 30) * 86_400_000;
    res.json({ symbol, snapshots: getStore().listSnapshots(symbol, since) });
});

watchlistRouter.put("/:symbol", async (req, res, next) => {
    try {
        const symbol = String(req.params.symbol).toUpperCase();
        if (!SYMBOL.test(symbol)) {
            return res.status(400).json({ error: "Invalid symbol." });
        }
        const store = getStore();
        const existing = store.getWatch(symbol);
        if (existing) {
            return res.json(present(existing));
        }
        const dash = await getDashboard(symbol);
        if (dash.sections.length === 0) {
            return res.status(404).json({ error: `No data found for ${symbol}.`, sources: dash.sources });
        }
        const now = Date.now();
        store.addWatch(symbol, dash.name, now);
        // First pass in the background: facts, then the reports. The page polls the bookmark and its feed.
        // If this pass is cut short (a restart), the scheduler picks the bookmark up ten minutes from now; a pass that finishes sets the real schedule.
        const retry = now + 10 * 60_000;
        store.updateWatch(symbol, { nextQuoteAt: retry, nextFactsAt: retry, nextFilingsAt: retry });
        void refreshAll(symbol).catch((error) => console.error(`[stock-api] first pass for ${symbol} failed`, error));
        return res.status(201).json(present(store.getWatch(symbol) as WatchRow));
    } catch (error) {
        return next(error);
    }
});

watchlistRouter.delete("/:symbol", (req, res) => {
    const symbol = String(req.params.symbol).toUpperCase();
    const removed = getStore().removeWatch(symbol);
    res.status(removed ? 200 : 404).json(removed ? { symbol, removed: true } : { error: `${symbol} is not bookmarked.` });
});

watchlistRouter.post("/:symbol/refresh", (req, res) => {
    const symbol = String(req.params.symbol).toUpperCase();
    if (!getStore().getWatch(symbol)) {
        return res.status(404).json({ error: `${symbol} is not bookmarked.` });
    }
    void refreshAll(symbol).catch((error) => console.error(`[stock-api] refresh of ${symbol} failed`, error));
    return res.status(202).json({ symbol, started: true });
});
