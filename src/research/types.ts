/** A single piece of information about a company, as ONE source reported it. Facts are never merged here. */
export type Unit = "usd" | "pct" | "shares" | "ratio" | "number" | "text" | "date";

export interface Fact {
    /** Stable id shared across sources, e.g. `market_cap`; the curated view groups by it. */
    field: string;
    label: string;
    value: number | string | null;
    unit: Unit;
    /** Source id: `yahoo`, `sec`, `finnhub`. */
    source: string;
    /** What period the number covers: `now`, `TTM`, `FY2025 (ended 2025-09-27)`. Facts of different periods are different fields. */
    period?: string;
    /** When the source says it was true (ISO date). */
    asOf?: string;
    /** Where a person can check it. */
    url?: string;
}

export interface SourceReport {
    id: string;
    label: string;
    /** `ok` = facts returned; `skipped` = not configured; `error` = the call failed (any cached facts are still returned as stale). */
    status: "ok" | "skipped" | "error";
    error?: string;
    fetchedAt: number;
    stale?: boolean;
    facts: Fact[];
}

export interface Passage {
    source: string;
    /** `10-K FY2025 · Item 1A Risk factors`. */
    where: string;
    text: string;
    url?: string;
}

export interface FilingRef {
    form: string;
    filed: string;
    period?: string;
    accession: string;
    url: string;
}

export interface Provider {
    id: string;
    label: string;
    /** True when the provider can run (e.g. its API key is set). */
    enabled(): boolean;
    /** Why it is off, for the `skipped` report. */
    disabledReason(): string;
    fetch(symbol: string): Promise<Fact[]>;
}

export type Agreement = "single" | "agree" | "differs";

export interface CuratedItem {
    field: string;
    label: string;
    value: number | string | null;
    unit: Unit;
    source: string;
    period?: string;
    asOf?: string;
    url?: string;
    agreement: Agreement;
    /** Same field from the other sources, when they disagree or are merely present. */
    others: { source: string; value: number | string | null; period?: string }[];
}

export interface CuratedSection {
    id: string;
    title: string;
    items: CuratedItem[];
}
