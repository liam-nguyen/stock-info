import { createClient } from "redis";
import { config } from "../config";

export interface RedisLikeClient {
    get(key: string): Promise<string | null>;
    mGet(keys: string[]): Promise<(string | null)[]>;
    set(key: string, value: string, options?: { EX?: number }): Promise<unknown>;
    connect(): Promise<unknown>;
    isOpen?: boolean;
}

const redisClient = createClient({
    socket: {
        host: config.redisHost,
        port: config.redisPort,
    },
    password: config.redisPassword,
});

let redisAvailable = false;

redisClient.on("error", (error) => {
    console.error("Redis error:", error);
});

redisClient.on("ready", () => {
    redisAvailable = true;
});

redisClient.on("end", () => {
    redisAvailable = false;
});

export const isRedisAvailable = (): boolean => redisAvailable;

export const getRedisClient = (): RedisLikeClient => redisClient;

export const ensureRedisConnected = async (): Promise<void> => {
    try {
        if (!redisClient.isOpen) {
            await redisClient.connect();
        }
    } catch (error) {
        console.error("Redis connection failed — running without cache:", (error instanceof Error ? error.message : error));
    }
};
