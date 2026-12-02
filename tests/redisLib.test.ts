import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  const client = {
    isOpen: false,
    handlers: {} as Record<string, Handler[]>,
    connectCalls: 0,
    connectImpl: undefined as (() => Promise<unknown>) | undefined,
    on(event: string, handler: Handler) {
      (this.handlers[event] ??= []).push(handler);
      return this;
    },
    async connect(): Promise<unknown> {
      this.connectCalls += 1;
      if (this.connectImpl) {
        return this.connectImpl();
      }
      return undefined;
    },
    emit(event: string, ...args: unknown[]): void {
      for (const handler of this.handlers[event] ?? []) {
        handler(...args);
      }
    },
  };
  const createClientCalls: unknown[] = [];
  return { client, createClientCalls };
});

vi.mock("redis", () => ({
  createClient: (options: unknown) => {
    hoisted.createClientCalls.push(options);
    return hoisted.client;
  },
}));

async function importRedisLib() {
  vi.resetModules();
  return import("../src/lib/redis");
}

beforeEach(() => {
  hoisted.client.handlers = {};
  hoisted.client.connectCalls = 0;
  hoisted.client.connectImpl = undefined;
  hoisted.client.isOpen = false;
  hoisted.createClientCalls.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("src/lib/redis", () => {
  it("builds the client from config and starts out unavailable", async () => {
    const { config } = await import("../src/config");

    const lib = await importRedisLib();

    expect(hoisted.createClientCalls).toEqual([
      { socket: { host: config.redisHost, port: config.redisPort }, password: config.redisPassword },
    ]);
    expect(lib.isRedisAvailable()).toBe(false);
    expect(lib.getRedisClient()).toBe(hoisted.client);
  });

  it("tracks availability through ready/end events and logs errors", async () => {
    const lib = await importRedisLib();

    hoisted.client.emit("ready");
    expect(lib.isRedisAvailable()).toBe(true);

    hoisted.client.emit("end");
    expect(lib.isRedisAvailable()).toBe(false);

    const boom = new Error("connection reset");
    hoisted.client.emit("error", boom);
    expect(console.error).toHaveBeenCalledWith("Redis error:", boom);
  });

  it("connects only when the client is not open yet", async () => {
    const lib = await importRedisLib();

    await lib.ensureRedisConnected();
    expect(hoisted.client.connectCalls).toBe(1);

    hoisted.client.isOpen = true;
    await lib.ensureRedisConnected();
    expect(hoisted.client.connectCalls).toBe(1);
  });

  it("logs the message of a failed connect and keeps running without cache", async () => {
    const lib = await importRedisLib();
    hoisted.client.connectImpl = async () => {
      throw new Error("ECONNREFUSED");
    };

    await expect(lib.ensureRedisConnected()).resolves.toBeUndefined();

    expect(console.error).toHaveBeenCalledWith(
      "Redis connection failed — running without cache:",
      "ECONNREFUSED",
    );
  });

  it("logs non-Error connect failures verbatim", async () => {
    const lib = await importRedisLib();
    hoisted.client.connectImpl = async () => {
      throw "connection refused";
    };

    await expect(lib.ensureRedisConnected()).resolves.toBeUndefined();

    expect(console.error).toHaveBeenCalledWith(
      "Redis connection failed — running without cache:",
      "connection refused",
    );
  });
});
