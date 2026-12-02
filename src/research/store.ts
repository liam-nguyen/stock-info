import { getRedisClient } from "../lib/redis";

interface Stored<T> {
    fetchedAt: number;
    value: T;
}

export interface Cached<T> {
    value: T;
    fetchedAt: number;
    /** True when the refresh failed and the previous value is being served. */
    stale: boolean;
}

/**
 * Stale beats empty: serve the cached value while it is fresh; after that try to refresh; if the refresh fails, serve the
 * old value marked stale. The record lives 24 times longer than it stays fresh, so a long outage still has something to show.
 * Redis being down only means no caching.
 */
export async function cached<T>(key: string, freshSeconds: number, load: () => Promise<T>, opts: { force?: boolean } = {}): Promise<Cached<T>> {
    let old: Stored<T> | null;
    try {
        const raw = await getRedisClient().get(key);
        old = raw ? (JSON.parse(raw) as Stored<T>) : null;
    } catch {
        old = null;
    }
    if (!opts.force && old && Date.now() - old.fetchedAt < freshSeconds * 1000) {
        return { value: old.value, fetchedAt: old.fetchedAt, stale: false };
    }
    try {
        const value = await load();
        const rec: Stored<T> = { fetchedAt: Date.now(), value };
        try {
            await getRedisClient().set(key, JSON.stringify(rec), { EX: freshSeconds * 24 });
        } catch {
            /* cache write is best effort */
        }
        return { value, fetchedAt: rec.fetchedAt, stale: false };
    } catch (error) {
        if (old) {
            return { value: old.value, fetchedAt: old.fetchedAt, stale: true };
        }
        throw error;
    }
}
