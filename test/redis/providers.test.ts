import crypto from "node:crypto";
import dotenv from "dotenv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ICacheProvider } from "../../src/pkg/cache/cache.interface.js";
import { TEST_KEY_PREFIX } from "../../src/pkg/cache/prefix-guard.js";
import { RedisCacheProvider } from "../../src/pkg/cache/redis.js";
import { UpstashCacheProvider } from "../../src/pkg/cache/upstash.js";

dotenv.config({ quiet: true });

const RUN_PREFIX = `${TEST_KEY_PREFIX}${crypto.randomBytes(4).toString("hex")}:`;

if (!RUN_PREFIX.startsWith(TEST_KEY_PREFIX)) throw new Error("Refusing to run: test prefix must start with social-test:");

const warn = (message: string): void => {
    process.stderr.write(`\n[test:redis] WARNING: ${message}\n`);
};

const upstashUrl = process.env["UPSTASH_REDIS_REST_URL"]?.trim();
const upstashToken = process.env["UPSTASH_REDIS_REST_TOKEN"]?.trim();
const redisHost = process.env["REDIS_HOST"]?.trim();
const redisPort = Number(process.env["REDIS_PORT"] ?? 6379);
const redisPassword = process.env["REDIS_PASSWORD"]?.trim() || undefined;

const probeIoredis = async (): Promise<boolean> => {
    if (!redisHost) {
        warn("REDIS_HOST is not set, skipping the ioredis provider tests");
        return false;
    }
    const probe = new RedisCacheProvider({ host: redisHost, port: redisPort, password: redisPassword, keyPrefix: RUN_PREFIX });
    await probe.connect();
    const ready = probe.isReady();
    await probe.disconnect();
    if (!ready) warn(`Redis at ${redisHost}:${redisPort} is not reachable, skipping the ioredis provider tests`);
    return ready;
};

const hasUpstash = Boolean(upstashUrl && upstashToken);
if (!hasUpstash) warn("UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set, skipping the Upstash provider tests");
const hasIoredis = await probeIoredis();

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("deleteByPrefix safety guard", () => {
    it("refuses a provider whose effective prefix is not under social-test:", async () => {
        const redis = new RedisCacheProvider({ host: "127.0.0.1", port: 1, keyPrefix: "social:" });
        const upstash = new UpstashCacheProvider({ url: "https://example.invalid", token: "x", keyPrefix: "social:" });

        await expect(redis.deleteByPrefix("")).rejects.toThrow(/refuses to run/);
        await expect(redis.deleteByPrefix("auth:")).rejects.toThrow(/refuses to run/);
        await expect(upstash.deleteByPrefix("")).rejects.toThrow(/refuses to run/);
        await expect(upstash.deleteByPrefix("rate:")).rejects.toThrow(/refuses to run/);
    });

    it("refuses an empty or foreign prefix even on an unprefixed provider", async () => {
        const redis = new RedisCacheProvider({ host: "127.0.0.1", port: 1 });
        await expect(redis.deleteByPrefix("")).rejects.toThrow(/refuses to run/);
        await expect(redis.deleteByPrefix("social:")).rejects.toThrow(/refuses to run/);
    });
});

const contract = (name: string, create: () => ICacheProvider): void => {
    describe(name, () => {
        let cache: ICacheProvider;

        beforeAll(async () => {
            cache = create();
            await cache.connect();
            expect(cache.isReady()).toBe(true);
        });

        afterAll(async () => {
            await cache.deleteByPrefix("");
            await cache.disconnect();
        });

        it("get returns null for a missing key and the value after set", async () => {
            expect(await cache.get("t:get")).toBeNull();
            await cache.set("t:get", "hello");
            expect(await cache.get("t:get")).toBe("hello");
            expect(await cache.ttl("t:get")).toBe(-1);
        });

        it("set with a TTL expires the key", async () => {
            await cache.set("t:ttl", "soon gone", 2);
            expect(await cache.get("t:ttl")).toBe("soon gone");
            const remaining = await cache.ttl("t:ttl");
            expect(remaining).toBeGreaterThan(0);
            expect(remaining).toBeLessThanOrEqual(2);

            await sleep(2500);

            expect(await cache.get("t:ttl")).toBeNull();
            expect(await cache.ttl("t:ttl")).toBe(-2);
        });

        it("increment counts from 1, expire sets a TTL and setIfNotExists only sets once", async () => {
            expect(await cache.increment("t:counter")).toBe(1);
            expect(await cache.increment("t:counter")).toBe(2);
            expect(await cache.expire("t:counter", 60)).toBe(true);
            expect(await cache.ttl("t:counter")).toBeGreaterThan(0);
            expect(await cache.expire("t:missing", 60)).toBe(false);

            expect(await cache.setIfNotExists("t:nx", "first", 60)).toBe(true);
            expect(await cache.setIfNotExists("t:nx", "second", 60)).toBe(false);
            expect(await cache.get("t:nx")).toBe("first");
        });

        it("getMany returns values in key order with null for missing keys", async () => {
            await cache.set("t:many:1", "one");
            await cache.set("t:many:3", "three");

            expect(await cache.getMany(["t:many:1", "t:many:2", "t:many:3"])).toEqual(["one", null, "three"]);
            expect(await cache.getMany([])).toEqual([]);
        });

        it("increment and expire behave like a version key bump", async () => {
            expect(await cache.getMany(["t:ver:a"])).toEqual([null]);

            expect(await cache.increment("t:ver:a")).toBe(1);
            expect(await cache.expire("t:ver:a", 86_400)).toBe(true);
            expect(await cache.increment("t:ver:a")).toBe(2);
            expect(await cache.expire("t:ver:a", 86_400)).toBe(true);

            const remaining = await cache.ttl("t:ver:a");
            expect(remaining).toBeGreaterThan(86_000);
            expect(remaining).toBeLessThanOrEqual(86_400);
            expect(await cache.getMany(["t:ver:a", "t:ver:b"])).toEqual(["2", null]);
        });

        it("del removes keys and returns how many existed", async () => {
            await cache.set("t:del:1", "a");
            await cache.set("t:del:2", "b");

            expect(await cache.del("t:del:1", "t:del:2", "t:del:3")).toBe(2);
            expect(await cache.get("t:del:1")).toBeNull();
        });

        it("deleteByPrefix removes only keys under that prefix", async () => {
            for (let n = 0; n < 25; n += 1) await cache.set(`t:bulk:${n}`, String(n));
            await cache.set("t:other:keep", "keep");

            const removed = await cache.deleteByPrefix("t:bulk:");

            expect(removed).toBe(25);
            expect(await cache.get("t:bulk:0")).toBeNull();
            expect(await cache.get("t:bulk:24")).toBeNull();
            expect(await cache.get("t:other:keep")).toBe("keep");
        });

        it("deleteByPrefix with an empty prefix clears everything under the run prefix", async () => {
            await cache.set("t:clear:1", "x");

            await cache.deleteByPrefix("");

            expect(await cache.get("t:clear:1")).toBeNull();
            expect(await cache.get("t:other:keep")).toBeNull();
        });
    });
};

describe.runIf(hasIoredis)("ioredis provider", () => {
    contract("against a real Redis", () =>
        new RedisCacheProvider({ host: redisHost ?? "", port: redisPort, password: redisPassword, keyPrefix: RUN_PREFIX })
    );
});

describe.runIf(hasUpstash)("Upstash provider", () => {
    contract("against the Upstash REST API", () =>
        new UpstashCacheProvider({ url: upstashUrl ?? "", token: upstashToken ?? "", keyPrefix: RUN_PREFIX })
    );
});
