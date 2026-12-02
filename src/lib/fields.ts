/** Field projection helpers for query-selectable responses (`?fields=`).
 *
 * Callers pass a comma-separated list of dotted paths (relative to a result
 * item's `data` object), e.g. `?fields=quote.regularMarketPrice,quote.volume`.
 * Responses keep the same nesting as the full payload, so a projected field
 * lives at the exact same path as it would in an unprojected response.
 */

/** Parse the `fields` query param: "a.b, c.d" -> ["a.b", "c.d"]. */
export const parseFields = (raw: unknown): string[] => {
    if (typeof raw !== "string" || raw.trim() === "") {
        return [];
    }

    return raw
        .split(",")
        .map((field) => field.trim())
        .filter((field) => field.length > 0);
};

/** Resolve a dotted path against an object; undefined when absent. */
const getPath = (obj: unknown, path: string[]): unknown =>
    path.reduce<unknown>((current, key) => {
        if (current === null || typeof current !== "object") {
            return undefined;
        }
        return (current as Record<string, unknown>)[key];
    }, obj);

/** Set a nested value by dotted path (mutates `target`). */
const setPath = (target: Record<string, unknown>, path: string[], value: unknown): void => {
    let node = target;
    for (let i = 0; i < path.length - 1; i += 1) {
        const key = path[i];
        const existing = node[key];
        if (existing === null || typeof existing !== "object") {
            node[key] = {};
        }
        node = node[key] as Record<string, unknown>;
    }
    node[path[path.length - 1]] = value;
};

export interface Projection {
    data: Record<string, unknown>;
    missing: string[];
}

/**
 * Project `data` down to the requested dotted paths, preserving nesting.
 * Paths that resolve to nothing are reported in `missing` instead of being
 * invented as nulls.
 */
export const projectFields = (data: unknown, fields: string[]): Projection => {
    const projected: Record<string, unknown> = {};
    const missing: string[] = [];

    for (const field of fields) {
        const path = field.split(".");
        const value = getPath(data, path);
        if (value === undefined) {
            missing.push(field);
        } else {
            setPath(projected, path, value);
        }
    }

    return { data: projected, missing };
};

/**
 * Project `fields` across an array of result items that each carry a `data`
 * object (the /stocks and /bullions shape). Items without data (fetch errors)
 * pass through untouched — their error is the signal, not "missing fields".
 * Returns the projected items plus the sorted union of paths not found.
 */
export const projectResultItems = <T extends { data?: unknown }>(
    items: T[],
    fields: string[],
): { items: T[]; missing: string[] } => {
    const missing = new Set<string>();
    const projected = items.map((item) => {
        if (item.data === undefined) {
            return item;
        }
        const { data, missing: itemMissing } = projectFields(item.data, fields);
        itemMissing.forEach((field) => missing.add(field));
        return { ...item, data } as T;
    });
    return { items: projected, missing: Array.from(missing).sort() };
};
