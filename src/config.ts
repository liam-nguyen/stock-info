export const config = {
    port: Number(process.env.PORT ?? 3000),
    redisHost: process.env.REDIS_HOST,
    redisPort: Number(process.env.REDIS_PORT ?? 6379),
    redisPassword: process.env.REDIS_PASSWORD,
    cacheTtlSeconds: Number(process.env.CACHE_TTL_SECONDS ?? 60 * 60 * 24),
    /** Redis key prefix for options chains, e.g. `stock-api:options:AAPL`. */
    redisOptionsKeyPrefix: process.env.REDIS_OPTIONS_KEY_PREFIX ?? "stock-api:options",
    optionsCacheTtlSeconds: Number(process.env.OPTIONS_CACHE_TTL_SECONDS ?? process.env.CACHE_TTL_SECONDS ?? 60 * 60 * 24),
    refreshBaseMs: Number(process.env.REFRESH_BASE_MS ?? 60 * 60 * 1000),
    refreshJitterMaxMs: Number(process.env.REFRESH_JITTER_MAX_MS ?? 15 * 60 * 1000),
    /** crawl4ai-api base URL — scraped fund NAVs for the quote path (lib/fundNav.ts). */
    crawlerUrl: process.env.CRAWLER_URL ?? "http://crawl4ai-api:8091",
    /** Research: SEC asks automated clients to declare who they are. Set `SEC_USER_AGENT="Name contact@example.com"` to read filing documents. */
    secUserAgent: process.env.SEC_USER_AGENT ?? "stock-api-research (self-hosted)",
    /** Research: Finnhub is used only when a key is set (free keys exist). */
    finnhubApiKey: process.env.FINNHUB_API_KEY,
    /** Research caches: facts refresh hourly; filings change rarely. */
    researchFactsTtlSeconds: Number(process.env.RESEARCH_FACTS_TTL_SECONDS ?? 60 * 60),
    researchFilingTtlSeconds: Number(process.env.RESEARCH_FILING_TTL_SECONDS ?? 60 * 60 * 24 * 7),
    /** Watchlist: where bookmarks, kept reports and the change feed live (a mounted volume in production). */
    dbPath: process.env.STOCK_DB_PATH ?? "/data/stock.db",
    /** Watchlist scheduler: how often it looks for due work, and whether it runs at all (tests and one-off scripts turn it off). */
    schedulerTickMs: Number(process.env.SCHEDULER_TICK_MS ?? 60_000),
    schedulerEnabled: (process.env.SCHEDULER_ENABLED ?? "1") !== "0",
    /** Option evaluation: the house LLM gateway (reachable as llm-gateway on the redis_default network) and the model for the written read. */
    llmBaseUrl: process.env.LLM_BASE_URL ?? "http://llm-gateway:8096",
    llmModel: process.env.LLM_MODEL ?? "deepseek-v4.1-flash",
    llmTimeoutMs: Number(process.env.LLM_TIMEOUT_MS ?? 22_000),
    /** Option evaluation: the risk-free rate used in the pricing model (fraction). */
    riskFreeRate: Number(process.env.RISK_FREE_RATE ?? 0.04),
};
