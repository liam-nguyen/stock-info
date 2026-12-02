import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ENV_KEYS = [
  "PORT",
  "REDIS_HOST",
  "REDIS_PORT",
  "REDIS_PASSWORD",
  "CACHE_TTL_SECONDS",
  "REDIS_OPTIONS_KEY_PREFIX",
  "OPTIONS_CACHE_TTL_SECONDS",
  "REFRESH_BASE_MS",
  "REFRESH_JITTER_MAX_MS",
  "CRAWLER_URL",
] as const;

const originalEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }
  vi.resetModules();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalEnv[key];
    }
  }
});

async function loadConfig() {
  return (await import("../src/config")).config;
}

describe("config", () => {
  it("uses built-in defaults when no environment variable is set", async () => {
    const config = await loadConfig();

    expect(config.port).toBe(3000);
    expect(config.redisHost).toBeUndefined();
    expect(config.redisPort).toBe(6379);
    expect(config.redisPassword).toBeUndefined();
    expect(config.cacheTtlSeconds).toBe(86_400);
    expect(config.redisOptionsKeyPrefix).toBe("stock-api:options");
    expect(config.optionsCacheTtlSeconds).toBe(86_400);
    expect(config.refreshBaseMs).toBe(3_600_000);
    expect(config.refreshJitterMaxMs).toBe(900_000);
    expect(config.crawlerUrl).toBe("http://crawl4ai-api:8091");
  });

  it("reads every value from the environment when set", async () => {
    process.env.PORT = "8080";
    process.env.REDIS_HOST = "cache.internal";
    process.env.REDIS_PORT = "6380";
    process.env.REDIS_PASSWORD = "secret";
    process.env.CACHE_TTL_SECONDS = "120";
    process.env.REDIS_OPTIONS_KEY_PREFIX = "custom:options";
    process.env.OPTIONS_CACHE_TTL_SECONDS = "300";
    process.env.REFRESH_BASE_MS = "1000";
    process.env.REFRESH_JITTER_MAX_MS = "2000";
    process.env.CRAWLER_URL = "http://crawler.internal:9000";

    const config = await loadConfig();

    expect(config).toEqual({
      port: 8080,
      redisHost: "cache.internal",
      redisPort: 6380,
      redisPassword: "secret",
      cacheTtlSeconds: 120,
      redisOptionsKeyPrefix: "custom:options",
      optionsCacheTtlSeconds: 300,
      refreshBaseMs: 1000,
      refreshJitterMaxMs: 2000,
      crawlerUrl: "http://crawler.internal:9000",
      secUserAgent: "stock-api-research (self-hosted)",
      researchFactsTtlSeconds: 3600,
      researchFilingTtlSeconds: 604800,
      dbPath: "/data/stock.db",
      schedulerTickMs: 60000,
      schedulerEnabled: true,
      llmBaseUrl: "http://llm-gateway:8096",
      llmModel: "deepseek-v4.1-flash",
      llmTimeoutMs: 22000,
      riskFreeRate: 0.04,
    });
  });

  it("falls back to CACHE_TTL_SECONDS for the options TTL when OPTIONS_CACHE_TTL_SECONDS is unset", async () => {
    process.env.CACHE_TTL_SECONDS = "999";

    const config = await loadConfig();

    expect(config.cacheTtlSeconds).toBe(999);
    expect(config.optionsCacheTtlSeconds).toBe(999);
  });
});
