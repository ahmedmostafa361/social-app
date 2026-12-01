import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";

const original = { ...process.env };

const withEnv = (overrides: Record<string, string | undefined>): void => {
    vi.resetModules();
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
};

afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
    vi.resetModules();
});

describe("config: REDIS_KEY_PREFIX", () => {
    it("defaults to social: and accepts a custom prefix", async () => {
        withEnv({ REDIS_KEY_PREFIX: undefined });
        expect((await import("../../src/lib/config/env.js")).env.redis.keyPrefix).toBe("social:");

        withEnv({ REDIS_KEY_PREFIX: "myapp-dev:" });
        expect((await import("../../src/lib/config/env.js")).env.redis.keyPrefix).toBe("myapp-dev:");
    });

    it("rejects a prefix without a trailing colon or with bad characters", async () => {
        const exit = vi.spyOn(process, "exit").mockImplementation((() => {
            throw new Error("exit called");
        }) as never);
        const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

        for (const bad of ["social", "bad prefix:", "a*b:"]) {
            withEnv({ REDIS_KEY_PREFIX: bad });
            await expect(import("../../src/lib/config/env.js")).rejects.toThrow("exit called");
        }

        expect(exit).toHaveBeenCalledWith(1);
        expect(String(errors.mock.calls[0]?.[0])).toContain("REDIS_KEY_PREFIX");
    });

    it("the cache provider is built with the configured prefix", async () => {
        withEnv({ REDIS_KEY_PREFIX: "social-test:custom:" });
        const { cacheProvider } = await import("../../src/lib/cache/cache.js");
        const { fakeCache } = await import("../fakes/fake-cache.provider.js");

        await cacheProvider.set("some:key", "v");

        expect(fakeCache.rawKeys()).toEqual(["social-test:custom:some:key"]);
    });
});

describe("config: connectDB test-database guard", () => {
    it.each([
        ["a production-like name", "mongodb://127.0.0.1:1/social-app"],
        ["no database name", "mongodb://127.0.0.1:1"],
        ["no database name with options", "mongodb://127.0.0.1:1/?replicaSet=rs0"],
    ])("refuses NODE_ENV=test with %s and never connects", async (_label, url) => {
        withEnv({ DB_URL: url, NODE_ENV: "test" });
        const connect = vi.spyOn(mongoose, "connect");
        const { connectDB } = await import("../../src/lib/db/connection.js");

        await expect(connectDB()).rejects.toThrow(/Refusing to connect/);
        expect(connect).not.toHaveBeenCalled();
    });

    it("lets a database name containing 'test' through", async () => {
        withEnv({ DB_URL: "mongodb://127.0.0.1:1/my-Test-db?retryWrites=true", NODE_ENV: "test" });
        const connect = vi.spyOn(mongoose, "connect").mockRejectedValue(new Error("connect reached"));
        const { connectDB } = await import("../../src/lib/db/connection.js");

        await expect(connectDB()).rejects.toThrow("connect reached");
        expect(connect).toHaveBeenCalledTimes(1);
    });

    it("does not apply outside NODE_ENV=test", async () => {
        withEnv({ DB_URL: "mongodb://127.0.0.1:1/social-app", NODE_ENV: "development" });
        const connect = vi.spyOn(mongoose, "connect").mockRejectedValue(new Error("connect reached"));
        const { connectDB } = await import("../../src/lib/db/connection.js");

        await expect(connectDB()).rejects.toThrow("connect reached");
        expect(connect).toHaveBeenCalledTimes(1);
    });
});
