import { describe, expect, it } from "vitest";
import { advanceTime, expectError, useTestApp, type ApiResponse } from "../helpers/app.js";
import { createUser } from "../helpers/users.js";

const t = useTestApp();

const hitUntilLimited = async (limit: number, send: () => Promise<ApiResponse>): Promise<ApiResponse[]> => {
    const responses: ApiResponse[] = [];
    for (let attempt = 1; attempt <= limit + 1; attempt += 1) responses.push(await send());
    return responses;
};

const expectLimitedAfter = (responses: ApiResponse[], limit: number): void => {
    expect(responses).toHaveLength(limit + 1);
    for (const res of responses.slice(0, limit)) expect(res.status).not.toBe(429);

    const last = responses[limit] as ApiResponse;
    expectError(last, 429, "RATE_LIMITED");
    expect(last.headers["x-ratelimit-limit"]).toBe(String(limit));
    expect(last.headers["x-ratelimit-remaining"]).toBe("0");
    expect(Number(last.headers["retry-after"])).toBeGreaterThan(0);
    expect(last.body["details"].retryAfterSeconds).toBeGreaterThan(0);
};

describe("rate limits", () => {
    it("register: 10 per hour per IP", async () => {
        const responses = await hitUntilLimited(10, () => t.request.post("/api/auth/register").send({}));
        expectLimitedAfter(responses, 10);
    });

    it("login and google: 30 per 15 minutes per IP, shared by both routes", async () => {
        const responses = await hitUntilLimited(30, () => t.request.post("/api/auth/login").send({}));
        expectLimitedAfter(responses, 30);
        expectError(await t.request.post("/api/auth/google").send({}), 429, "RATE_LIMITED");
    });

    it("forgot-password and resend: 5 per 15 minutes per IP and email", async () => {
        const responses = await hitUntilLimited(5, () =>
            t.request.post("/api/auth/forgot-password").send({ email: "same@example.test" })
        );
        expectLimitedAfter(responses, 5);

        const other = await t.request.post("/api/auth/forgot-password").send({ email: "other@example.test" });
        expect(other.status).toBe(200);
    });

    it("verify-account and reset-password: 20 per 15 minutes per IP", async () => {
        const responses = await hitUntilLimited(20, () => t.request.post("/api/auth/verify-account").send({}));
        expectLimitedAfter(responses, 20);
        expectError(await t.request.post("/api/auth/reset-password").send({}), 429, "RATE_LIMITED");
    });

    it("refresh-token: 60 per 15 minutes per IP", async () => {
        const responses = await hitUntilLimited(60, () => t.request.post("/api/auth/refresh-token").send({}));
        expectLimitedAfter(responses, 60);
    });

    it("user search: 30 per minute, and the window resets with time", async () => {
        const responses = await hitUntilLimited(30, () => t.request.get("/api/users/search?q=a"));
        expectLimitedAfter(responses, 30);

        advanceTime(61_000);

        expect((await t.request.get("/api/users/search?q=a")).status).toBe(200);
    });

    it("follow: 200 per hour per user", async () => {
        const me = await createUser();
        const responses = await hitUntilLimited(200, () =>
            t.request.post(`/api/users/${"a".repeat(24)}/follow`).set(me.auth)
        );
        expectLimitedAfter(responses, 200);
    });

    it("profile picture changes: 20 per hour per user, shared by upload and upload-url", async () => {
        const me = await createUser();
        const responses = await hitUntilLimited(20, () => t.request.patch("/api/users/me/profile-picture").set(me.auth));
        expectLimitedAfter(responses, 20);
        expectError(
            await t.request.post("/api/users/me/profile-picture/upload-url").set(me.auth).send({}),
            429,
            "RATE_LIMITED"
        );
    });

    it("create post: 30 per hour per user, other users are unaffected", async () => {
        const me = await createUser();
        const other = await createUser();
        const responses = await hitUntilLimited(30, () => t.request.post("/api/posts").set(me.auth).send({}));
        expectLimitedAfter(responses, 30);

        expectError(await t.request.post("/api/posts").set(other.auth).send({}), 400, "EMPTY_POST");
    });

    it("create comment: 120 per hour per user", async () => {
        const me = await createUser();
        const responses = await hitUntilLimited(120, () =>
            t.request.post(`/api/posts/${"a".repeat(24)}/comments`).set(me.auth).send({ content: "x" })
        );
        expectLimitedAfter(responses, 120);
    });
});

describe("rate limit bookkeeping", () => {
    it("counts requests in the cache under the configured test prefix and reports the remaining budget", async () => {
        const first = await t.request.get("/api/users/search?q=a");
        const second = await t.request.get("/api/users/search?q=a");

        expect(first.headers["x-ratelimit-limit"]).toBe("30");
        expect(first.headers["x-ratelimit-remaining"]).toBe("29");
        expect(second.headers["x-ratelimit-remaining"]).toBe("28");

        const keys = t.fakes.cache.keys().filter((key) => key.startsWith("rate:user-search:"));
        expect(keys).toHaveLength(1);
        expect(t.fakes.cache.value(keys[0] ?? "")).toBe("2");
        expect(t.fakes.cache.rawKeys().every((key) => key.startsWith("social-test:"))).toBe(true);
    });

    it("keys authenticated limits by user, not by IP", async () => {
        const me = await createUser();

        await t.request.post("/api/posts").set(me.auth).send({});

        expect(t.fakes.cache.has(`rate:create-post:user:${me.id}`)).toBe(true);
    });

    it("starts every test with an empty cache", () => {
        expect(t.fakes.cache.keys()).toEqual([]);
    });

    it("lets requests through when the cache isn't ready (fails open)", async () => {
        t.fakes.cache.setReady(false);

        const res = await t.request.get("/api/users/search?q=a");

        expect(res.status).toBe(200);
        expect(res.headers["x-ratelimit-limit"]).toBeUndefined();
        expect(t.fakes.cache.keys()).toEqual([]);
    });

    it("lets requests through when the cache throws (fails open)", async () => {
        t.fakes.cache.setFailing(true);

        const res = await t.request.get("/api/users/search?q=a");

        expect(res.status).toBe(200);
        expect(res.headers["x-ratelimit-limit"]).toBeUndefined();
    });
});
