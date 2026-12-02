/**
 * Shared cache primitives for stock and options services.
 * Consolidates the duplicated parse/normalize/align patterns.
 */

// --- Record parsing ---

export interface CacheRecordShape {
    symbol: string;
    fetchedAt: number;
    nextRefreshAt: number;
}

export function parseCachedRecord<T extends CacheRecordShape>(raw: string | null): T | null {
    if (!raw) {
        return null;
    }
    try {
        const parsed = JSON.parse(raw) as T;
        if (
            typeof parsed?.symbol === "string" &&
            typeof parsed?.fetchedAt === "number" &&
            typeof parsed?.nextRefreshAt === "number"
        ) {
            return parsed;
        }
        return null;
    } catch {
        return null;
    }
}

// --- Yahoo response normalization ---

/** Narrow an unknown to a plain object (not null/array). */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** Narrow an unknown to an array (empty array when absent). */
export function asArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

/** Finite number or null (no string coercion — use `finiteNumberForScale` for that). */
export function asNumber(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Yahoo date-ish value → epoch ms. Accepts Date, ISO string, or epoch seconds/ms. */
export function toTimestampMs(value: unknown): number | null {
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.getTime();
    }
    if (typeof value === "string") {
        const ms = Date.parse(value);
        return Number.isNaN(ms) ? null : ms;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
        return value < 1e12 ? value * 1000 : value;
    }
    return null;
}

/** Yahoo sometimes returns `quote` as a one-element array; downstream expects a single object. */
export function normalizeQuoteArray(data: unknown): unknown {
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
        return data;
    }
    const d = data as Record<string, unknown>;
    const q = d.quote;
    if (Array.isArray(q) && q.length > 0 && typeof q[0] === "object" && q[0] !== null) {
        return { ...d, quote: q[0] };
    }
    return data;
}

/** Ensure the result uses the requested ticker on `data.quote.symbol` (proxy-consistency). */
export function alignQuoteSymbol(data: unknown, requestedUpper: string): unknown {
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
        return data;
    }
    const d = data as Record<string, unknown>;
    const q = d.quote;
    if (q && typeof q === "object" && !Array.isArray(q)) {
        return {
            ...d,
            quote: { ...(q as Record<string, unknown>), symbol: requestedUpper },
        };
    }
    return data;
}

/** Finalize payload: normalize quote array, then align ticker. */
export function finalizePayload(data: unknown, requestedUpper: string): unknown {
    return alignQuoteSymbol(normalizeQuoteArray(data), requestedUpper);
}