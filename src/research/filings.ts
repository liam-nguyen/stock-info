import { config } from "../config";
import { getText, htmlToText } from "./http";
import type { Passage } from "./types";

export const ITEM_TITLES: Record<string, string> = {
    "1": "Business",
    "1A": "Risk factors",
    "1B": "Unresolved staff comments",
    "1C": "Cybersecurity",
    "2": "Properties",
    "3": "Legal proceedings",
    "5": "Market for the stock",
    "7": "Management's discussion (MD&A)",
    "7A": "Market risk",
    "8": "Financial statements",
    "9A": "Controls and procedures",
};

/** Display order. (A plain object cannot hold it: integer-like keys such as "7" always come before "1A".) */
export const ITEM_ORDER = ["1", "1A", "1B", "1C", "2", "3", "5", "7", "7A", "8", "9A"];

const ITEM_RE = /(?:^|\n)\s*item\s+(1A|1B|1C|10|11|12|13|14|15|16|1|2|3|4|5|6|7A|7|8|9A|9B|9C|9)\s*[.:\-—–]?\s/gi;

/**
 * Cut a 10-K's text into its Items. The table of contents also contains every "Item N", so for each item the LONGEST span
 * wins (the real section, not the one-line contents entry).
 */
export function splitSections(text: string): Record<string, string> {
    const marks: { key: string; at: number }[] = [];
    for (const m of text.matchAll(ITEM_RE)) {
        marks.push({ key: m[1].toUpperCase(), at: m.index + (m[0].startsWith("\n") ? 1 : 0) });
    }
    const best: Record<string, string> = {};
    marks.forEach((mark, i) => {
        const end = marks[i + 1]?.at ?? text.length;
        const body = text.slice(mark.at, end).trim();
        if (body.length > (best[mark.key]?.length ?? 0)) {
            best[mark.key] = body;
        }
    });
    const out: Record<string, string> = {};
    for (const key of ITEM_ORDER) {
        if (best[key] && best[key].length > 400) {
            out[key] = best[key];
        }
    }
    return out;
}

/** 10-Q Items are numbered again in Part II, so keys carry the part: `I-2` is MD&A, `II-1A` risk factors. */
export const QITEM_TITLES: Record<string, string> = {
    "I-1": "Financial statements",
    "I-2": "Management's discussion (MD&A)",
    "I-3": "Market risk",
    "I-4": "Controls and procedures",
    "II-1": "Legal proceedings",
    "II-1A": "Risk factors",
    "II-2": "Share sales and buybacks",
    "II-5": "Other information",
};
export const QITEM_ORDER = ["I-1", "I-2", "I-3", "I-4", "II-1", "II-1A", "II-2", "II-5"];

const PART_RE = /(?:^|\n)\s*part\s+(II|I)\b/gi;

export function splitQuarterSections(text: string): Record<string, string> {
    const parts = [...text.matchAll(PART_RE)].map((m) => ({ part: m[1].toUpperCase(), at: m.index }));
    const marks: { key: string; at: number }[] = [];
    for (const m of text.matchAll(ITEM_RE)) {
        const at = m.index + (m[0].startsWith("\n") ? 1 : 0);
        const part = [...parts].reverse().find((p) => p.at <= at)?.part ?? "I";
        marks.push({ key: `${part}-${m[1].toUpperCase()}`, at });
    }
    const best: Record<string, string> = {};
    marks.forEach((mark, i) => {
        const end = marks[i + 1]?.at ?? text.length;
        const body = text.slice(mark.at, end).trim();
        if (body.length > (best[mark.key]?.length ?? 0)) {
            best[mark.key] = body;
        }
    });
    const out: Record<string, string> = {};
    for (const key of QITEM_ORDER) {
        if (best[key] && best[key].length > 200) {
            out[key] = best[key];
        }
    }
    return out;
}

/** Fetch one filing document and cut it into sections (10-K by Item, 10-Q by Part and Item). */
export async function loadSections(form: string, url: string): Promise<Record<string, string>> {
    const text = htmlToText(await getText(url, config.secUserAgent));
    return form === "10-Q" ? splitQuarterSections(text) : splitSections(text);
}

export interface TenK {
    form: string;
    filed: string;
    period?: string;
    url: string;
    sections: Record<string, string>;
}

export async function loadTenK(filing: { form: string; filed: string; period?: string; url: string }): Promise<TenK> {
    const html = await getText(filing.url, config.secUserAgent);
    return { ...filing, sections: splitSections(htmlToText(html)) };
}

/** Paragraphs merged to a readable size, each tagged with where in the filing it came from. */
export function passagesOf(tenk: TenK, source = "sec"): Passage[] {
    return passagesFromSections(`${tenk.form} filed ${tenk.filed}`, tenk.url, tenk.sections, ITEM_ORDER, ITEM_TITLES, source);
}

/** The same for any report: `order` lists the section keys in reading order, `titles` names them (`Item 1A Risk factors`). */
export function passagesFromSections(label: string, url: string, sections: Record<string, string>, order: string[], titles: Record<string, string>, source = "sec"): Passage[] {
    const out: Passage[] = [];
    const tenk = { sections, url };
    for (const key of order.filter((k) => sections[k])) {
        const body = sections[key];
        const place = key.includes("-") ? `Part ${key.split("-")[0]} Item ${key.split("-")[1]}` : `Item ${key}`;
        const where = `${label} · ${place} ${titles[key] ?? ""}`.trim();
        let buf = "";
        for (const para of body.split("\n")) {
            const p = para.trim();
            if (!p) {
                continue;
            }
            buf = buf ? `${buf} ${p}` : p;
            if (buf.length >= 500) {
                out.push({ source, where, text: buf.slice(0, 1400), url: tenk.url });
                buf = "";
            }
        }
        if (buf.length > 80) {
            out.push({ source, where, text: buf.slice(0, 1400), url: tenk.url });
        }
    }
    return out;
}

/** Every query word must appear; passages with more hits first. */
export function searchPassages(passages: Passage[], q: string, limit: number): Passage[] {
    const words = q.toLowerCase().split(/[^a-z0-9$%.]+/).filter((w) => w.length > 1);
    if (words.length === 0) {
        return [];
    }
    return passages
        .map((p) => {
            const t = p.text.toLowerCase();
            return { p, hits: words.reduce((n, w) => n + (t.split(w).length - 1), 0), all: words.every((w) => t.includes(w)) };
        })
        .filter((x) => x.all)
        .sort((a, b) => b.hits - a.hits)
        .slice(0, limit)
        .map((x) => x.p);
}
