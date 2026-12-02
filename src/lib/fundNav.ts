/**
 * Live NAV quotes for funds Yahoo doesn't carry (crawl4ai-api scrapes the provider page).
 *
 * The quote path prices these symbols from the scraped NAV; the ratio entries in
 * symbolProxy.ts remain only for the /history, /earnings and /options fallbacks.
 *
 * crawl4ai-api contract: GET /fund/:symbol -> 200 {ok, symbol, fund:{unit_value,
 * unit_value_asof, change, change_pct, ...}, meta}; 404 = never fetched (POST /fund
 * {symbol} triggers one cache-first fetch); 502 = upstream down with no cache.
 */

import { config } from "../config";
import { asNumber, asRecord } from "./cacheBase";

const FUND_NAV_SYMBOLS = new Set(["NHFSMKX98"]);

/** True when the symbol's quote should come from the NAV source rather than Yahoo. */
export function hasFundNavSource(symbol: string): boolean {
    return FUND_NAV_SYMBOLS.has(symbol.trim().toUpperCase());
}

const NAV_TIMEOUT_MS = 10_000;

/** GET the fund's NAV; on 404 trigger one cache-first POST and use its response. */
async function fetchFundNavBody(symbol: string): Promise<unknown> {
    const base = config.crawlerUrl.replace(/\/+$/, "");
    const resp = await fetch(`${base}/fund/${encodeURIComponent(symbol)}`, {
        signal: AbortSignal.timeout(NAV_TIMEOUT_MS),
    });
    if (resp.ok) {
        return resp.json();
    }
    if (resp.status !== 404) {
        throw new Error(`HTTP ${resp.status} from crawl4ai-api for ${symbol}`);
    }
    const refreshed = await fetch(`${base}/fund`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ symbol }),
        signal: AbortSignal.timeout(NAV_TIMEOUT_MS),
    });
    if (!refreshed.ok) {
        throw new Error(`HTTP ${refreshed.status} from crawl4ai-api for ${symbol}`);
    }
    return refreshed.json();
}

/**
 * Yahoo-shaped quote payload for a NAV-sourced fund. Throws on any upstream
 * failure — same contract as a failed Yahoo fetch; callers keep their cache/stale handling.
 *
 * A NAV is once-daily, so `regularMarketTime` is the as-of date anchored late in the
 * US trading day (every US timezone then renders the as-of date) and `marketState` is
 * CLOSED — there is no intraday session. `navSource` marks the payload as synthesized,
 * analogous to `proxyBy` on ratio-proxied quotes.
 */
export async function fetchFundNavQuote(symbol: string): Promise<unknown> {
    const body = asRecord(await fetchFundNavBody(symbol));
    const fund = asRecord(body?.fund);
    const unitValue = asNumber(fund?.unit_value);
    if (body?.ok !== true || fund === undefined || unitValue === null) {
        throw new Error(`Invalid fund NAV payload from crawl4ai-api for ${symbol}`);
    }

    const name = typeof fund.name === "string" && fund.name.trim() !== "" ? fund.name : symbol;
    const change = asNumber(fund.change);
    const changePct = asNumber(fund.change_pct);
    const asofMs =
        typeof fund.unit_value_asof === "string" ? Date.parse(`${fund.unit_value_asof}T20:00:00.000Z`) : Number.NaN;

    return {
        quote: {
            symbol,
            shortName: name,
            longName: name,
            currency: "USD",
            regularMarketPrice: unitValue,
            ...(change !== null
                ? { regularMarketChange: change, regularMarketPreviousClose: unitValue - change }
                : {}),
            ...(changePct !== null ? { regularMarketChangePercent: changePct } : {}),
            ...(Number.isFinite(asofMs) ? { regularMarketTime: new Date(asofMs).toISOString() } : {}),
            marketState: "CLOSED",
        },
        fund,
        navSource: "crawl4ai",
    };
}
