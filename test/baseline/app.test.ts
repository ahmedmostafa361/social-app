import { describe, expect, it } from "vitest";
import { expectError, useTestApp } from "../helpers/app.js";
import { createUser } from "../helpers/users.js";

const t = useTestApp();

describe("app: health and routing", () => {
    it("serves /health", async () => {
        const res = await t.request.get("/health");

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ message: "Server is running", success: true });
        expect(res.body.uptime).toEqual(expect.any(Number));
    });

    it("answers unknown routes with 404 ROUTE_NOT_FOUND", async () => {
        const get = await t.request.get("/api/nothing/here");
        const post = await t.request.post("/somewhere");

        expectError(get, 404, "ROUTE_NOT_FOUND");
        expect(get.body.message).toBe("Route GET /api/nothing/here not found");
        expectError(post, 404, "ROUTE_NOT_FOUND");
        expect(post.body.message).toBe("Route POST /somewhere not found");
    });

    it("sets security headers and hides the framework", async () => {
        const res = await t.request.get("/health");

        expect(res.headers["x-powered-by"]).toBeUndefined();
        expect(res.headers["x-content-type-options"]).toBe("nosniff");
    });

    it("allows the configured CORS origin with credentials and no other", async () => {
        const allowed = await t.request.get("/health").set("Origin", "http://localhost:4200");
        const denied = await t.request.get("/health").set("Origin", "http://evil.example");

        expect(allowed.headers["access-control-allow-origin"]).toBe("http://localhost:4200");
        expect(allowed.headers["access-control-allow-credentials"]).toBe("true");
        expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
    });
});

describe("app: correlation id and error shape", () => {
    it("generates a correlation id and puts the same one in error bodies", async () => {
        const res = await t.request.get("/api/users/me");

        expect(res.headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
        expect(res.body).toEqual({
            message: "Authentication required",
            success: false,
            code: "NO_TOKEN",
            correlationId: res.headers["x-correlation-id"],
        });
    });

    it("echoes a valid incoming correlation id and replaces an invalid one", async () => {
        const valid = await t.request.get("/health").set("X-Correlation-ID", "trace-12345678");
        const invalid = await t.request.get("/health").set("X-Correlation-ID", "x");

        expect(valid.headers["x-correlation-id"]).toBe("trace-12345678");
        expect(invalid.headers["x-correlation-id"]).not.toBe("x");
    });

    it("keeps error details such as retryAfterSeconds and sets Retry-After", async () => {
        const user = await createUser();
        for (let attempt = 1; attempt <= 4; attempt += 1) {
            await t.request.post("/api/auth/login").send({ email: user.email, password: "Wrong12345" });
        }

        const res = await t.request.post("/api/auth/login").send({ email: user.email, password: "Wrong12345" });

        expectError(res, 429, "ACCOUNT_LOCKED");
        expect(res.body.details).toEqual({ retryAfterSeconds: 900 });
        expect(res.headers["retry-after"]).toBe("900");
    });
});

describe("app: request bodies", () => {
    it("rejects malformed JSON with 400 INVALID_JSON", async () => {
        const res = await t.request.post("/api/auth/login").set("Content-Type", "application/json").send('{"email": ');
        expectError(res, 400, "INVALID_JSON");
    });

    it("rejects JSON bodies over 100kb with 413 PAYLOAD_TOO_LARGE", async () => {
        const res = await t.request.post("/api/auth/login").send({ email: "a@b.test", password: "x".repeat(120_000) });
        expectError(res, 413, "PAYLOAD_TOO_LARGE");
    });

    it("treats a missing body as an empty object and answers with a validation error", async () => {
        const res = await t.request.post("/api/auth/login");
        expectError(res, 400, "VALIDATION_ERROR");
    });
});
