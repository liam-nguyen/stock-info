import type { FilingRef } from "../research/types";

export type Filing = FilingRef & { document: string };
export type Role = "latest" | "prior" | "current" | "year-latest" | "year-prior";
export type Wanted = Filing & { role: Role };

/**
 * Which reports to keep for a bookmarked company (decided 2026-12-02: "all the quarters of the year, the latest annual report, and last year too"):
 *  - the latest 10-K and the one before it (`latest`, `prior`),
 *  - every 10-Q filed after the latest 10-K: this fiscal year so far (`current`),
 *  - every 10-Q filed between the previous 10-K and the latest one: the year the latest annual report covers (`year-latest`),
 *  - every 10-Q filed between the 10-K before that and the previous one: the year before (`year-prior`).
 * A company's fourth quarter lives inside its 10-K, so there is no Q4 10-Q. Amendments (10-K/A) are ignored. Foreign filers (20-F, 6-K) are not kept.
 */
export function pickReports(filings: Filing[]): Wanted[] {
    const newest = (a: Filing, b: Filing): number => b.filed.localeCompare(a.filed) || b.accession.localeCompare(a.accession);
    const tenKs = filings.filter((f) => f.form === "10-K").sort(newest);
    const tenQs = filings.filter((f) => f.form === "10-Q").sort(newest);
    const [latest, prior, third] = tenKs;
    const out: Wanted[] = [];
    if (!latest) {
        return out;
    }
    out.push({ ...latest, role: "latest" });
    if (prior) {
        out.push({ ...prior, role: "prior" });
    }
    for (const q of tenQs) {
        if (q.filed > latest.filed) {
            out.push({ ...q, role: "current" });
        } else if (!prior || q.filed > prior.filed) {
            out.push({ ...q, role: "year-latest" });
        } else if (!third || q.filed > third.filed) {
            out.push({ ...q, role: "year-prior" });
        }
    }
    return out.sort(newest);
}
