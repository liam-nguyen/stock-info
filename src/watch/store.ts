import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { config } from "../config";

/**
 * The durable side of stock-api: bookmarked symbols, the reports kept for them, a small history of key numbers, and a feed of what
 * changed. SQLite in one file on a mounted volume (Redis stays a pure cache). Report text is gzipped.
 */
export interface WatchRow {
    symbol: string;
    name: string | null;
    addedAt: number;
    nextQuoteAt: number;
    lastQuoteAt: number | null;
    nextFactsAt: number;
    lastFactsAt: number | null;
    nextFilingsAt: number;
    lastFilingsAt: number | null;
    filingsReason: string | null;
    earningsAt: number | null;
    lastError: string | null;
    /** The key numbers at the last quote refresh. */
    latest: Record<string, unknown> | null;
}

export interface ReportMeta {
    accession: string;
    symbol: string;
    form: string;
    filed: string;
    period: string | null;
    url: string;
    fetchedAt: number;
    /** `latest` / `prior` = the two annual reports; quarters: `current` (since the latest 10-K), `year-latest`, `year-prior`. */
    role: string;
    sections: { item: string; title: string; chars: number }[];
}

export interface EventRow {
    id: number;
    at: number;
    symbol: string;
    kind: string;
    text: string;
}

export interface SnapshotRow {
    at: number;
    values: Record<string, number>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS watch (
  symbol TEXT PRIMARY KEY, name TEXT, added_at INTEGER NOT NULL,
  next_quote_at INTEGER NOT NULL DEFAULT 0, last_quote_at INTEGER,
  next_facts_at INTEGER NOT NULL DEFAULT 0, last_facts_at INTEGER,
  next_filings_at INTEGER NOT NULL DEFAULT 0, last_filings_at INTEGER,
  filings_reason TEXT, earnings_at INTEGER, last_error TEXT, latest TEXT
);
CREATE TABLE IF NOT EXISTS report (
  accession TEXT PRIMARY KEY, symbol TEXT NOT NULL, form TEXT NOT NULL, filed TEXT NOT NULL, period TEXT, url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL, role TEXT NOT NULL, sections BLOB NOT NULL, outline TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS report_symbol ON report(symbol, filed DESC);
CREATE TABLE IF NOT EXISTS event (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, symbol TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS event_at ON event(at DESC);
CREATE TABLE IF NOT EXISTS snapshot (symbol TEXT NOT NULL, at INTEGER NOT NULL, vals TEXT NOT NULL, PRIMARY KEY (symbol, at));
`;

type Row = Record<string, unknown>;
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function toWatch(r: Row): WatchRow {
    return {
        symbol: String(r.symbol),
        name: str(r.name),
        addedAt: Number(r.added_at),
        nextQuoteAt: Number(r.next_quote_at),
        lastQuoteAt: num(r.last_quote_at),
        nextFactsAt: Number(r.next_facts_at),
        lastFactsAt: num(r.last_facts_at),
        nextFilingsAt: Number(r.next_filings_at),
        lastFilingsAt: num(r.last_filings_at),
        filingsReason: str(r.filings_reason),
        earningsAt: num(r.earnings_at),
        lastError: str(r.last_error),
        latest: typeof r.latest === "string" ? (JSON.parse(r.latest) as Record<string, unknown>) : null,
    };
}

export class WatchStore {
    private readonly db: DatabaseSync;

    constructor(path: string) {
        this.db = new DatabaseSync(path);
        this.db.exec("PRAGMA journal_mode = WAL");
        this.db.exec(SCHEMA);
    }

    close(): void {
        this.db.close();
    }

    // ── bookmarks ──
    addWatch(symbol: string, name: string | null, now: number): WatchRow {
        this.db.prepare("INSERT INTO watch (symbol, name, added_at) VALUES (?, ?, ?) ON CONFLICT(symbol) DO UPDATE SET name = COALESCE(excluded.name, name)").run(symbol, name, now);
        return this.getWatch(symbol) as WatchRow;
    }

    removeWatch(symbol: string): boolean {
        return Number(this.db.prepare("DELETE FROM watch WHERE symbol = ?").run(symbol).changes) > 0;
    }

    getWatch(symbol: string): WatchRow | null {
        const r = this.db.prepare("SELECT * FROM watch WHERE symbol = ?").get(symbol) as Row | undefined;
        return r ? toWatch(r) : null;
    }

    listWatch(): WatchRow[] {
        return (this.db.prepare("SELECT * FROM watch ORDER BY added_at").all() as Row[]).map(toWatch);
    }

    /** Update some columns of one bookmark (only the keys given). */
    updateWatch(symbol: string, patch: Partial<Omit<WatchRow, "symbol" | "addedAt">>): void {
        const cols: Record<string, string> = {
            name: "name", nextQuoteAt: "next_quote_at", lastQuoteAt: "last_quote_at", nextFactsAt: "next_facts_at", lastFactsAt: "last_facts_at",
            nextFilingsAt: "next_filings_at", lastFilingsAt: "last_filings_at", filingsReason: "filings_reason", earningsAt: "earnings_at", lastError: "last_error", latest: "latest",
        };
        const sets: string[] = [];
        const vals: (string | number | null)[] = [];
        for (const [k, v] of Object.entries(patch)) {
            if (cols[k] && v !== undefined) {
                sets.push(`${cols[k]} = ?`);
                vals.push(k === "latest" ? (v === null ? null : JSON.stringify(v)) : (v as string | number | null));
            }
        }
        if (sets.length) {
            this.db.prepare(`UPDATE watch SET ${sets.join(", ")} WHERE symbol = ?`).run(...vals, symbol);
        }
    }

    // ── reports ──
    hasReport(accession: string): boolean {
        return this.db.prepare("SELECT 1 FROM report WHERE accession = ?").get(accession) !== undefined;
    }

    saveReport(meta: Omit<ReportMeta, "sections">, sections: Record<string, string>, titles: Record<string, string>, order: string[]): void {
        // `order` is the reading order of the keys (a plain object would put integer-like keys such as "7" before "1A").
        const outline = order.filter((item) => sections[item] !== undefined).map((item) => ({ item, title: titles[item] ?? "", chars: sections[item].length }));
        this.db
            .prepare("INSERT OR REPLACE INTO report (accession, symbol, form, filed, period, url, fetched_at, role, sections, outline) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(meta.accession, meta.symbol, meta.form, meta.filed, meta.period, meta.url, meta.fetchedAt, meta.role, gzipSync(JSON.stringify(sections)), JSON.stringify(outline));
    }

    /** Re-label what role a stored report plays (a new 10-K moves the old `latest` to `prior`). */
    setRole(accession: string, role: string): void {
        this.db.prepare("UPDATE report SET role = ? WHERE accession = ?").run(role, accession);
    }

    /** Forget reports that are no longer wanted. */
    dropReports(symbol: string, keep: string[]): number {
        const have = (this.db.prepare("SELECT accession FROM report WHERE symbol = ?").all(symbol) as Row[]).map((r) => String(r.accession));
        let n = 0;
        for (const a of have.filter((x) => !keep.includes(x))) {
            n += Number(this.db.prepare("DELETE FROM report WHERE accession = ?").run(a).changes);
        }
        return n;
    }

    listReports(symbol: string): ReportMeta[] {
        return (this.db.prepare("SELECT accession, symbol, form, filed, period, url, fetched_at, role, outline FROM report WHERE symbol = ? ORDER BY filed DESC").all(symbol) as Row[]).map((r) => ({
            accession: String(r.accession), symbol: String(r.symbol), form: String(r.form), filed: String(r.filed), period: str(r.period), url: String(r.url),
            fetchedAt: Number(r.fetched_at), role: String(r.role), sections: JSON.parse(String(r.outline)) as ReportMeta["sections"],
        }));
    }

    getReport(accession: string): { meta: ReportMeta; sections: Record<string, string> } | null {
        const r = this.db.prepare("SELECT * FROM report WHERE accession = ?").get(accession) as Row | undefined;
        if (!r) {
            return null;
        }
        return {
            meta: {
                accession: String(r.accession), symbol: String(r.symbol), form: String(r.form), filed: String(r.filed), period: str(r.period), url: String(r.url),
                fetchedAt: Number(r.fetched_at), role: String(r.role), sections: JSON.parse(String(r.outline)) as ReportMeta["sections"],
            },
            sections: JSON.parse(gunzipSync(r.sections as Uint8Array).toString("utf8")) as Record<string, string>,
        };
    }

    // ── feed ──
    addEvent(symbol: string, kind: string, text: string, now: number): void {
        this.db.prepare("INSERT INTO event (at, symbol, kind, text) VALUES (?, ?, ?, ?)").run(now, symbol, kind, text);
    }

    listEvents(limit = 30, symbol?: string): EventRow[] {
        const rows = (symbol
            ? this.db.prepare("SELECT * FROM event WHERE symbol = ? ORDER BY at DESC, id DESC LIMIT ?").all(symbol, limit)
            : this.db.prepare("SELECT * FROM event ORDER BY at DESC, id DESC LIMIT ?").all(limit)) as Row[];
        return rows.map((r) => ({ id: Number(r.id), at: Number(r.at), symbol: String(r.symbol), kind: String(r.kind), text: String(r.text) }));
    }

    // ── history of key numbers ──
    addSnapshot(symbol: string, at: number, values: Record<string, number>): void {
        this.db.prepare("INSERT OR REPLACE INTO snapshot (symbol, at, vals) VALUES (?, ?, ?)").run(symbol, at, JSON.stringify(values));
    }

    listSnapshots(symbol: string, sinceMs: number): SnapshotRow[] {
        return (this.db.prepare("SELECT at, vals FROM snapshot WHERE symbol = ? AND at >= ? ORDER BY at").all(symbol, sinceMs) as Row[]).map((r) => ({
            at: Number(r.at),
            values: JSON.parse(String(r.vals)) as Record<string, number>,
        }));
    }

    pruneSnapshots(olderThanMs: number): void {
        this.db.prepare("DELETE FROM snapshot WHERE at < ?").run(olderThanMs);
    }
}

let shared: WatchStore | null = null;

/** The process-wide store (path from STOCK_DB_PATH, default /data/stock.db). Tests replace it with `setStore`. */
export function getStore(): WatchStore {
    if (!shared) {
        shared = new WatchStore(config.dbPath);
    }
    return shared;
}

export function setStore(store: WatchStore | null): void {
    shared = store;
}
