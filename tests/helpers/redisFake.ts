/**
 * In-memory stand-in for the redis client module (`src/lib/redis`).
 *
 * Test files register it with:
 *   vi.mock("../src/lib/redis", () => import("./helpers/redisFake"));
 *
 * The module exposes the same surface the services consume (`getRedisClient`)
 * plus a mutable `redisState` used to seed cache entries and simulate Redis
 * being down (failGet / failSet / failMGet) without a server.
 */

import type { RedisLikeClient } from "../../src/lib/redis";

export interface SetCall {
  key: string;
  value: string;
  options?: { EX?: number };
}

export const redisState = {
  data: new Map<string, string>(),
  getCalls: [] as string[],
  setCalls: [] as SetCall[],
  mGetCalls: [] as string[][],
  failGet: false,
  failSet: false,
  failMGet: false,
  exposeMGet: true,
  reset(): void {
    this.data.clear();
    this.getCalls = [];
    this.setCalls = [];
    this.mGetCalls = [];
    this.failGet = false;
    this.failSet = false;
    this.failMGet = false;
    this.exposeMGet = true;
  },
};

/** Seed a raw cache value (string kept as-is; anything else is JSON-encoded). */
export function seedRaw(key: string, raw: string): void {
  redisState.data.set(key, raw);
}

export function seedRecord(key: string, record: unknown): void {
  redisState.data.set(key, JSON.stringify(record));
}

export function lastSetCall(): SetCall | undefined {
  return redisState.setCalls[redisState.setCalls.length - 1];
}

function buildClient(): RedisLikeClient {
  const client: Record<string, unknown> = {
    async get(key: string): Promise<string | null> {
      redisState.getCalls.push(key);
      if (redisState.failGet) {
        throw new Error("redis get failed");
      }
      return redisState.data.get(key) ?? null;
    },
    async set(key: string, value: string, options?: { EX?: number }): Promise<unknown> {
      redisState.setCalls.push({ key, value, options });
      if (redisState.failSet) {
        throw new Error("redis set failed");
      }
      redisState.data.set(key, value);
      return "OK";
    },
    async connect(): Promise<unknown> {
      return undefined;
    },
    isOpen: true,
  };

  if (redisState.exposeMGet) {
    client.mGet = async (keys: string[]): Promise<(string | null)[]> => {
      redisState.mGetCalls.push(keys);
      if (redisState.failMGet) {
        throw new Error("redis mget failed");
      }
      return keys.map((key) => redisState.data.get(key) ?? null);
    };
  }

  return client as unknown as RedisLikeClient;
}

export const getRedisClient = (): RedisLikeClient => buildClient();
export const isRedisAvailable = (): boolean => true;
export const ensureRedisConnected = async (): Promise<void> => undefined;
