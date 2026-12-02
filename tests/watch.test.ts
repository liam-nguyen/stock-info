import { beforeEach, describe, expect, it, vi } from "vitest";

import { splitQuarterSections } from "../src/research/filings";
import { eastern, filingsPlan, marketOpen, nextFactsAt, nextQuoteAt } from "../src/watch/policy";
import { pickReports, type Filing } from "../src/watch/reports";
import { WatchStore, setStore } from "../src/watch/store";
import { syncFilings } from "../src/watch/sync";
import { refreshAll, refreshQuote, tick } from "../src/watch/scheduler";
import { installFetch, jsonResponse, textResponse } from "./helpers/fetchFake";
import { requestApp } from "./helpers/probe";
import { redisState } from "./helpers/redisFake";
import { yahooState } from "./helpers/yahooFake";

vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));
vi.mock("yahoo-finance2", () => import("./helpers/yahooFake"));

import { createApp } from "../src/app";
import { openApiSpec } from "../src/research/openapi";

const app = createApp();
const utc = (s: string): number => Date.parse(s);
const MIN = 60_000;

describe("schedule policy", () => {
    it("knows when the US market is open (Eastern time, weekdays)", () => {
        expect(eastern(utc("2026-12-02T15:00:00Z"))).toEqual({ weekday: 3, minutes: 600 });
        expect(marketOpen(utc("2026-12-02T15:00:00Z"))).toBe(true); // Wed 10:00 ET
        expect(marketOpen(utc("2026-12-02T14:29:00Z"))).toBe(false); // 9:29 ET
        expect(marketOpen(utc("2026-12-02T21:00:00Z"))).toBe(false); // 16:00 ET
        expect(marketOpen(utc("2026-12-05T15:00:00Z"))).toBe(false); // Saturday
        expect(marketOpen(utc("2026-07-01T14:00:00Z"))).toBe(true); // summer time: 10:00 EDT
    });

    it("fetches quotes every 15 minutes while open, once just after the close, then at the next open", () => {
        const open = utc("2026-12-02T15:00:00Z");
        expect(nextQuoteAt(open)).toBe(open + 15 * MIN);
        expect(nextQuoteAt(utc("2026-12-02T21:05:00Z"))).toBe(utc("2026-12-02T21:10:00Z")); // closing snapshot 16:10 ET
        expect(nextQuoteAt(utc("2026-12-02T22:00:00Z"))).toBe(utc("2026-12-03T14:30:00Z")); // Thursday open
        expect(nextQuoteAt(utc("2026-12-04T22:00:00Z"))).toBe(utc("2026-12-07T14:30:00Z")); // Friday evening -> Monday open
    });

    it("refreshes company facts once on weekday mornings", () => {
        expect(nextFactsAt(utc("2026-12-02T22:00:00Z"))).toBe(utc("2026-12-03T11:30:00Z")); // 06:30 ET Thursday
        expect(nextFactsAt(utc("2026-12-04T22:00:00Z"))).toBe(utc("2026-12-07T11:30:00Z")); // skips the weekend
    });

    it("checks for filings every 6 hours, and every 30 minutes when a report is likely", () => {
        const now = utc("2026-12-02T15:00:00Z");
        expect(filingsPlan(now, {})).toMatchObject({ hot: false, nextAt: now + 6 * 60 * MIN, reason: "Every 6 hours" });
        const soon = filingsPlan(now, { earningsAt: now + 12 * 60 * MIN });
        expect(soon).toMatchObject({ hot: true, nextAt: now + 30 * MIN });
        expect(soon.reason).toContain("earnings expected");
        expect(filingsPlan(now, { earningsAt: now - 3 * 86_400_000 }).reason).toContain("earnings were");
        expect(filingsPlan(now, { earningsAt: now + 30 * 86_400_000 }).hot).toBe(false);
        expect(filingsPlan(now, { earningsAt: now + 2 * 86_400_000 }).hot).toBe(false); // more than a day ahead
        // the quarter after 2026-06-27 ends 2026-09-27; its report is due 20-60 days later
        expect(filingsPlan(utc("2026-11-01T15:00:00Z"), { lastPeriodEnd: "2026-06-27" }).reason).toContain("next quarterly report");
        expect(filingsPlan(utc("2026-10-05T15:00:00Z"), { lastPeriodEnd: "2026-06-27" }).hot).toBe(false);
    });

    it("waits for SEC filing hours (06:00-22:00 ET, weekdays) when hot", () => {
        const late = utc("2026-12-03T03:30:00Z"); // 22:30 ET Wednesday
        const plan = filingsPlan(late, { earningsAt: late + 12 * 60 * MIN });
        expect(plan.hot).toBe(true);
        expect(plan.nextAt).toBe(utc("2026-12-03T11:00:00Z")); // 06:00 ET Thursday
    });
});

const filing = (form: string, filed: string, accession: string, period = ""): Filing => ({ form, filed, accession, period, url: `https://www.sec.gov/Archives/edgar/data/1/${accession.replace(/-/g, "")}/d.htm`, document: "d.htm" });

describe("which reports are kept", () => {
    const list = [
        filing("10-Q", "2027-05-01", "q-2027-05"), filing("10-Q", "2027-02-01", "q-2027-02"),
        filing("10-K", "2026-11-03", "k-2026"),
        filing("10-Q", "2026-07-31", "q-2026-07"), filing("10-Q", "2026-05-01", "q-2026-05"), filing("10-Q", "2026-01-30", "q-2026-01"),
        filing("10-K", "2025-10-31", "k-2025"),
        filing("10-Q", "2025-08-01", "q-2025-08"),
        filing("10-K", "2024-11-01", "k-2024"),
        filing("8-K", "2026-11-02", "8k"),
    ];

    it("keeps the latest and previous annual reports and the quarters of this year, the year of the latest annual report, and the year before", () => {
        const picked = pickReports(list);
        expect(picked.map((p) => `${p.accession}:${p.role}`)).toEqual([
            "q-2027-05:current", "q-2027-02:current", "k-2026:latest", "q-2026-07:year-latest", "q-2026-05:year-latest", "q-2026-01:year-latest", "k-2025:prior", "q-2025-08:year-prior",
        ]);
    });

    it("handles a company with one annual report, and none", () => {
        expect(pickReports([filing("10-K", "2026-02-01", "k"), filing("10-Q", "2025-08-01", "old"), filing("10-Q", "2026-05-01", "new")]).map((p) => `${p.accession}:${p.role}`)).toEqual(["new:current", "k:latest", "old:year-latest"]);
        expect(pickReports([filing("10-Q", "2026-05-01", "only-q"), filing("8-K", "2026-05-01", "x")])).toEqual([]);
    });
});

const QTEXT = [
    "PART I — FINANCIAL INFORMATION",
    "Item 1. Financial Statements",
    `Condensed consolidated statements of operations. ${"Net sales were reported for the quarter in several segments. ".repeat(8)}`,
    "Item 2. Management's Discussion and Analysis",
    `Results of operations for the quarter. ${"Gross margin improved on a better mix of services revenue. ".repeat(8)}`,
    "Item 3. Quantitative and Qualitative Disclosures About Market Risk",
    `Interest rate and foreign currency risk. ${"There were no material changes since the annual report. ".repeat(6)}`,
    "PART II — OTHER INFORMATION",
    "Item 1. Legal Proceedings",
    `Epic Games and other matters are described below. ${"The Company believes the claims are without merit. ".repeat(6)}`,
    "Item 1A. Risk Factors",
    `Supply chain disruption could harm results. ${"Currency movements may reduce margins. ".repeat(8)}`,
].join("\n");

describe("10-Q sections", () => {
    it("tells Part I Item 1 from Part II Item 1", () => {
        const s = splitQuarterSections(QTEXT);
        expect(Object.keys(s).sort()).toEqual(["I-1", "I-2", "I-3", "II-1", "II-1A"]);
        expect(s["I-1"]).toContain("statements of operations");
        expect(s["II-1"]).toContain("Epic Games");
        expect(s["II-1A"]).toContain("Supply chain");
    });
});

describe("the store", () => {
    let store: WatchStore;
    beforeEach(() => {
        store = new WatchStore(":memory:");
    });

    it("keeps bookmarks and updates only the fields given", () => {
        store.addWatch("AAPL", "Apple Inc.", 1000);
        store.addWatch("MSFT", null, 2000);
        store.updateWatch("AAPL", { nextQuoteAt: 5, latest: { at: 1, values: { price: 3 } }, lastError: "boom" });
        const a = store.getWatch("AAPL");
        expect(a).toMatchObject({ symbol: "AAPL", name: "Apple Inc.", nextQuoteAt: 5, lastError: "boom", latest: { at: 1, values: { price: 3 } } });
        expect(store.listWatch().map((w) => w.symbol)).toEqual(["AAPL", "MSFT"]);
        store.addWatch("AAPL", null, 9999); // adding again keeps the name and the date
        expect(store.getWatch("AAPL")).toMatchObject({ name: "Apple Inc.", addedAt: 1000 });
        expect(store.removeWatch("AAPL")).toBe(true);
        expect(store.removeWatch("AAPL")).toBe(false);
    });

    it("round-trips report text compressed, with an outline, and drops what is not wanted", () => {
        const meta = { accession: "a1", symbol: "AAPL", form: "10-K", filed: "2026-11-03", period: "2026-09-26", url: "https://x/a1", fetchedAt: 7, role: "latest" };
        store.saveReport(meta, { "1A": "Risk ".repeat(500), "7": "MD&A" }, { "1A": "Risk factors", "7": "MD&A" }, ["1", "1A", "7"]);
        store.saveReport({ ...meta, accession: "a2", filed: "2025-10-31", role: "prior" }, { "1": "Business" }, { "1": "Business" }, ["1"]);
        const got = store.getReport("a1");
        expect(got?.sections["1A"]).toBe("Risk ".repeat(500));
        expect(got?.meta.sections).toEqual([{ item: "1A", title: "Risk factors", chars: 2500 }, { item: "7", title: "MD&A", chars: 4 }]);
        expect(store.listReports("AAPL").map((r) => r.accession)).toEqual(["a1", "a2"]); // newest first
        store.setRole("a1", "prior");
        expect(store.listReports("AAPL")[0].role).toBe("prior");
        expect(store.dropReports("AAPL", ["a1"])).toBe(1);
        expect(store.hasReport("a2")).toBe(false);
        expect(store.getReport("nope")).toBeNull();
    });

    it("keeps a feed and a history of numbers, and prunes old history", () => {
        store.addEvent("AAPL", "filing", "10-Q filed", 10);
        store.addEvent("MSFT", "info", "kept", 20);
        expect(store.listEvents(10).map((e) => e.symbol)).toEqual(["MSFT", "AAPL"]);
        expect(store.listEvents(10, "AAPL")).toHaveLength(1);
        store.addSnapshot("AAPL", 100, { price: 1 });
        store.addSnapshot("AAPL", 200, { price: 2 });
        expect(store.listSnapshots("AAPL", 150).map((s) => s.values.price)).toEqual([2]);
        store.pruneSnapshots(150);
        expect(store.listSnapshots("AAPL", 0)).toHaveLength(1);
    });
});

const SUBMISSIONS = (extra: { form: string; acc: string; filed: string; period: string; doc: string }[] = []) => {
    const rows = [...extra, { form: "10-Q", acc: "0000320193-26-000020", filed: "2026-08-01", period: "2026-06-27", doc: "q3.htm" }, { form: "10-K", acc: "0000320193-26-000026", filed: "2026-11-03", period: "2026-09-26", doc: "k26.htm" }, { form: "10-K", acc: "0000320193-25-000079", filed: "2025-10-31", period: "2025-09-27", doc: "k25.htm" }, { form: "8-K", acc: "0000320193-26-000030", filed: "2026-11-20", period: "", doc: "8k.htm" }]
        .sort((a, b) => b.filed.localeCompare(a.filed));
    return { filings: { recent: { form: rows.map((r) => r.form), accessionNumber: rows.map((r) => r.acc), filingDate: rows.map((r) => r.filed), reportDate: rows.map((r) => r.period), primaryDocument: rows.map((r) => r.doc) } } };
};

const KTEXT = `Item 1. Business\n${"We sell products worldwide through retail and online stores. ".repeat(12)}\nItem 1A. Risk Factors\n${"Supply chain concentration could disrupt production of devices. ".repeat(12)}\nItem 7. Management's Discussion\n${"Net sales increased because of services growth. ".repeat(12)}`;
const html = (text: string): string => `<html><body>${text.split("\n").map((l) => `<p>${l}</p>`).join("")}</body></html>`;

function installSec(opts: { extra?: Parameters<typeof SUBMISSIONS>[0]; blocked?: string[] } = {}): void {
    installFetch((url) => {
        if (url.includes("efts.sec.gov")) {
            return jsonResponse({ hits: { hits: [{ _id: "320193", _source: { entity: "Apple Inc. (AAPL)" } }] } });
        }
        if (url.includes("companyfacts")) {
            return jsonResponse({ facts: {} });
        }
        if (url.includes("submissions")) {
            return jsonResponse(SUBMISSIONS(opts.extra));
        }
        if (url.includes("/Archives/edgar/")) {
            if (opts.blocked?.some((b) => url.includes(b))) {
                return textResponse("blocked", 403);
            }
            return textResponse(html(url.includes("q3") || url.includes("q4") ? QTEXT : KTEXT));
        }
        throw new Error(`unexpected fetch ${url}`);
    });
}

const YAHOO = {
    price: { longName: "Apple Inc.", regularMarketPrice: 243.5, marketCap: 3.6e12 },
    summaryDetail: { trailingPE: 40, dividendYield: 0.003, fiftyTwoWeekHigh: 260, fiftyTwoWeekLow: 169 },
    defaultKeyStatistics: { pegRatio: 4 },
    financialData: { profitMargins: 0.27, returnOnEquity: 1.4 },
    calendarEvents: { earnings: { earningsDate: [new Date("2027-01-29T21:00:00Z")] } },
};

let store: WatchStore;
beforeEach(() => {
    store = new WatchStore(":memory:");
    setStore(store);
    redisState.reset();
    yahooState.reset();
    yahooState.setResult("quoteSummary", YAHOO);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("syncFilings", () => {
    it("fetches the wanted reports once, labels their roles, and announces only new ones afterwards", async () => {
        installSec();
        store.addWatch("AAPL", "Apple Inc.", 1);
        const first = await syncFilings("AAPL", { store, pauseMs: 0, announce: false });
        expect(first).toMatchObject({ failed: [], kept: 3 });
        expect(first.added).toHaveLength(3);
        expect(first.newestPeriod).toBe("2026-09-26");
        expect(store.listReports("AAPL").map((r) => `${r.form}:${r.role}`)).toEqual(["10-K:latest", "10-Q:year-latest", "10-K:prior"]);
        expect(store.listEvents(10)).toEqual([]); // the first fill is silent
        const q = store.getReport("0000320193-26-000020");
        expect(Object.keys(q?.sections ?? {}).sort()).toEqual(["I-1", "I-2", "I-3", "II-1", "II-1A"]);
        // nothing new: nothing fetched
        installSec();
        const second = await syncFilings("AAPL", { store, pauseMs: 0, announce: true });
        expect(second.added).toEqual([]);
    });

    it("does not call an old filing news when it is only now being kept", async () => {
        installSec();
        const r = await syncFilings("AAPL", { store, pauseMs: 0, announce: true, now: utc("2027-06-01T12:00:00Z") });
        expect(r.added).toHaveLength(3);
        expect(store.listEvents(5)).toEqual([]);
    });

    it("announces a new quarterly report and re-labels the others when a new annual report arrives", async () => {
        installSec();
        await syncFilings("AAPL", { store, pauseMs: 0 });
        installSec({ extra: [{ form: "10-Q", acc: "0000320193-27-000010", filed: "2027-02-01", period: "2026-12-26", doc: "q4.htm" }] });
        const r = await syncFilings("AAPL", { store, pauseMs: 0, announce: true });
        expect(r.added).toEqual(["0000320193-27-000010"]);
        expect(store.listEvents(5)[0]).toMatchObject({ kind: "filing", symbol: "AAPL" });
        expect(store.listEvents(5)[0].text).toContain("10-Q filed 2027-02-01 (period ending 2026-12-26)");
        expect(store.listReports("AAPL")[0]).toMatchObject({ accession: "0000320193-27-000010", role: "current" });
    });

    it("records a failure in the feed, keeps the rest, and retries the missing report next time", async () => {
        installSec({ blocked: ["k25.htm"] });
        const r = await syncFilings("AAPL", { store, pauseMs: 0, announce: true });
        expect(r.failed).toEqual(["0000320193-25-000079"]);
        expect(r.kept).toBe(2);
        expect(store.listEvents(5).find((e) => e.kind === "error")?.text).toContain("403");
        installSec();
        const again = await syncFilings("AAPL", { store, pauseMs: 0, announce: true });
        expect(again.added).toEqual(["0000320193-25-000079"]);
    });
});

describe("the scheduler", () => {
    it("runs the jobs that are due, records the numbers, and schedules the next ones", async () => {
        installSec();
        const now = utc("2026-12-02T15:00:00Z");
        store.addWatch("AAPL", null, now - 1000);
        const out = await tick(now, store);
        expect(out.ran.map((r) => `${r.job}:${r.ok}`)).toEqual(["facts:true", "filings:true"]);
        const w = store.getWatch("AAPL");
        expect(w).toMatchObject({ name: "Apple Inc.", lastFactsAt: now, lastFilingsAt: now, lastError: null });
        expect(w?.nextFactsAt).toBe(utc("2026-12-03T11:30:00Z"));
        expect(w?.earningsAt).toBe(utc("2027-01-29T21:00:00Z"));
        expect(w?.latest?.values).toMatchObject({ price: 243.5, pe_trailing: 40, peg: 4 });
        expect(w?.latest?.tones).toMatchObject({ pe_trailing: "danger", peg: "danger" });
        expect(store.listSnapshots("AAPL", 0)).toHaveLength(1);
        expect(store.listReports("AAPL")).toHaveLength(3);
        expect(store.listEvents(5)[0].text).toContain("Kept 3 reports");
        // not due yet: nothing runs
        expect((await tick(now + MIN, store)).ran).toEqual([]);
        // later, the quote job runs by itself (facts are not due until tomorrow)
        const later = now + 20 * MIN;
        store.updateWatch("AAPL", { nextQuoteAt: now + 15 * MIN });
        expect((await tick(later, store)).ran.map((r) => r.job)).toEqual(["quote"]);
        expect(store.getWatch("AAPL")?.nextQuoteAt).toBe(later + 15 * MIN);
    });

    it("delays only the failing job by ten minutes and says why", async () => {
        installFetch((url) => {
            if (url.includes("submissions")) {
                return textResponse("busy", 503);
            }
            if (url.includes("efts.sec.gov")) {
                return jsonResponse({ hits: { hits: [{ _id: "320193", _source: { entity: "Apple Inc. (AAPL)" } }] } });
            }
            return jsonResponse({ facts: {} });
        });
        const now = utc("2026-12-02T15:00:00Z");
        store.addWatch("AAPL", null, now);
        const out = await tick(now, store);
        expect(out.ran.map((r) => `${r.job}:${r.ok}`)).toEqual(["facts:true", "filings:false"]);
        const w = store.getWatch("AAPL");
        expect(w?.nextFilingsAt).toBe(now + 10 * MIN);
        expect(w?.lastError).toContain("filings: data.sec.gov answered 503");
        expect(w?.lastFactsAt).toBe(now);
        // the next tick retries only the filings job, ten minutes later
        installSec();
        expect((await tick(now + 10 * MIN, store)).ran.map((r) => `${r.job}:${r.ok}`)).toEqual(["filings:true"]);
        expect(store.getWatch("AAPL")?.lastError).toBeNull();
    });

    it("tightens the filing schedule near earnings", async () => {
        installSec();
        const now = utc("2027-01-29T15:00:00Z"); // earnings are that evening
        store.addWatch("AAPL", null, now);
        store.updateWatch("AAPL", { earningsAt: utc("2027-01-29T21:00:00Z") });
        await refreshAll("AAPL", store, now);
        const w = store.getWatch("AAPL");
        expect(w?.filingsReason).toContain("Every 30 minutes (earnings expected");
        expect(w?.nextFilingsAt).toBe(now + 30 * MIN);
    });
});

describe("watchlist routes", () => {
    it("bookmarks a symbol, starts the first pass, and lists it with its schedule", async () => {
        installSec();
        const put = await requestApp(app, { method: "PUT", url: "/watchlist/aapl" });
        expect(put.status).toBe(201);
        expect(put.body).toMatchObject({ symbol: "AAPL", name: "Apple Inc." });
        await vi.waitFor(() => expect(store.listReports("AAPL")).toHaveLength(3), { timeout: 4000 });
        const list = (await requestApp(app, { url: "/watchlist" })).body as { items: { symbol: string; reports: { count: number; newest: { form: string } }; schedule: { filings: { rule: string } }; latest: { values: Record<string, number> } }[] };
        expect(list.items).toHaveLength(1);
        expect(list.items[0].reports.count).toBe(3);
        expect(list.items[0].reports.newest.form).toBe("10-K");
        expect(list.items[0].latest.values.price).toBe(243.5);
        const again = await requestApp(app, { method: "PUT", url: "/watchlist/AAPL" });
        expect(again.status).toBe(200);
    });

    it("refuses an unknown symbol and a bad one, and unbookmarks", async () => {
        installFetch((url) => (url.includes("efts.sec.gov") ? jsonResponse({ hits: { hits: [] } }) : textResponse("x", 404)));
        yahooState.setError("quoteSummary", new Error("Not Found"));
        expect((await requestApp(app, { method: "PUT", url: "/watchlist/ZZZZ" })).status).toBe(404);
        expect((await requestApp(app, { method: "PUT", url: "/watchlist/not%20ok!" })).status).toBe(400);
        store.addWatch("AAPL", null, 1);
        expect((await requestApp(app, { method: "DELETE", url: "/watchlist/AAPL" })).status).toBe(200);
        expect((await requestApp(app, { method: "DELETE", url: "/watchlist/AAPL" })).status).toBe(404);
        expect((await requestApp(app, { method: "POST", url: "/watchlist/AAPL/refresh" })).status).toBe(404);
    });

    it("serves kept reports and searches across all of them", async () => {
        installSec();
        store.addWatch("AAPL", "Apple Inc.", 1);
        await syncFilings("AAPL", { store, pauseMs: 0 });
        const list = (await requestApp(app, { url: "/research/AAPL/reports" })).body as { watched: boolean; reports: { accession: string; form: string; role: string; sections: { item: string }[] }[] };
        expect(list.watched).toBe(true);
        expect(list.reports.map((r) => `${r.form}:${r.role}`)).toEqual(["10-K:latest", "10-Q:year-latest", "10-K:prior"]);
        const q = list.reports.find((r) => r.form === "10-Q") as { accession: string };
        const text = (await requestApp(app, { url: `/research/AAPL/reports/${q.accession}?section=II-1A` })).body as { text: string };
        expect(text.text).toContain("Supply chain disruption");
        expect((await requestApp(app, { url: `/research/AAPL/reports/${q.accession}?section=9Z` })).status).toBe(404);
        expect((await requestApp(app, { url: `/research/MSFT/reports/${q.accession}?section=II-1A` })).status).toBe(404);
        const raw = (await requestApp(app, { url: "/research/AAPL/raw?q=supply%20chain&source=sec" })).body as { passages: { where: string }[] };
        expect(raw.passages.some((p) => p.where.includes("10-Q") && p.where.includes("Part II Item 1A Risk factors"))).toBe(true);
        expect(raw.passages.some((p) => p.where.includes("10-K"))).toBe(true);
        const notWatched = (await requestApp(app, { url: "/research/MSFT/reports" })).body as { watched: boolean; reports: unknown[] };
        expect(notWatched).toMatchObject({ watched: false, reports: [] });
    });

    it("lists the feed and the history of numbers", async () => {
        store.addWatch("AAPL", null, 1);
        store.addEvent("AAPL", "filing", "10-Q filed 2027-02-01", Date.now());
        store.addSnapshot("AAPL", Date.now(), { price: 10 });
        expect(((await requestApp(app, { url: "/watchlist/events?limit=5" })).body as { events: unknown[] }).events).toHaveLength(1);
        expect(((await requestApp(app, { url: "/watchlist/AAPL/snapshots?days=7" })).body as { snapshots: unknown[] }).snapshots).toHaveLength(1);
    });

    it("lists the watchlist routes in the OpenAPI document with their methods", () => {
        const p = openApiSpec.paths as Record<string, Record<string, unknown>>;
        expect(Object.keys(p["/watchlist/{symbol}"]).sort()).toEqual(["delete", "put"]);
        expect(Object.keys(p["/watchlist/{symbol}/refresh"])).toEqual(["post"]);
        expect(p["/research/{symbol}/reports/{accession}"]).toBeDefined();
    });
});
