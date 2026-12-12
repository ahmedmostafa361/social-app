import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildTestContainer, useTestApp } from "./helpers/app.js";
import { input, miniApp, validate } from "./helpers/mini-app.js";
import { routeTable } from "./helpers/routes.js";
import { createUser } from "./helpers/users.js";

const t = useTestApp();

const BAD = "not-an-object-id";

const invalid = (message: string, path: string) => ({
    message,
    success: false,
    code: "VALIDATION_ERROR",
    details: { issues: [{ path, message: message.slice(path.length + 2) }] },
    correlationId: expect.any(String),
});

type Method = "get" | "post" | "patch" | "delete";

describe("validation: bad ObjectId params give 400 VALIDATION_ERROR with details.issues", () => {
    const cases: [Method, string, string, string][] = [
        ["delete", `/api/auth/sessions/${BAD}`, "sessionId", "Invalid session id"],
        ["get", `/api/users/${BAD}`, "userId", "Invalid user id"],
        ["get", `/api/users/${BAD}/followers`, "userId", "Invalid user id"],
        ["get", `/api/users/${BAD}/following`, "userId", "Invalid user id"],
        ["get", `/api/users/${BAD}/posts`, "userId", "Invalid user id"],
        ["post", `/api/users/${BAD}/follow`, "userId", "Invalid user id"],
        ["delete", `/api/users/${BAD}/follow`, "userId", "Invalid user id"],
        ["delete", `/api/users/me/followers/${BAD}`, "userId", "Invalid user id"],
        ["post", `/api/users/me/follow-requests/${BAD}/accept`, "userId", "Invalid user id"],
        ["delete", `/api/users/me/follow-requests/${BAD}`, "userId", "Invalid user id"],
        ["get", `/api/posts/${BAD}`, "postId", "Invalid post id"],
        ["patch", `/api/posts/${BAD}`, "postId", "Invalid post id"],
        ["delete", `/api/posts/${BAD}`, "postId", "Invalid post id"],
        ["get", `/api/posts/${BAD}/comments`, "postId", "Invalid post id"],
        ["post", `/api/posts/${BAD}/comments`, "postId", "Invalid post id"],
        ["get", `/api/comments/${BAD}`, "commentId", "Invalid comment id"],
        ["patch", `/api/comments/${BAD}`, "commentId", "Invalid comment id"],
        ["delete", `/api/comments/${BAD}`, "commentId", "Invalid comment id"],
        ["post", `/api/blocks/${BAD}`, "userId", "Invalid user id"],
        ["delete", `/api/blocks/${BAD}`, "userId", "Invalid user id"],
    ];

    it.each(cases)("%s %s", async (method, url, path, message) => {
        const user = await createUser();

        const res = await t.request[method](url).set(user.auth).send({ content: "hello" });

        expect(res.status).toBe(400);
        expect(res.body).toEqual(invalid(`${path}: ${message}`, path));
    });

    it("an invalid :userName gives 400 with the userName path", async () => {
        const res = await t.request.get("/api/users/username/abc!");

        expect(res.status).toBe(400);
        expect(res.body).toEqual(
            invalid("userName: Username can only contain letters, numbers, dots and underscores", "userName")
        );
    });

    it("a multipart body is validated after multer", async () => {
        const user = await createUser();

        const res = await t.request.post("/api/posts").set(user.auth).field("content", "x".repeat(5000));

        expect(res.status).toBe(400);
        expect(res.body.code).toBe("VALIDATION_ERROR");
        expect(res.body.details.issues[0].path).toBe("content");
        expect(res.body.message).toBe(`content: ${res.body.details.issues[0].message}`);
    });

    it("lists every issue, and message stays the joined text", async () => {
        const res = await t.request.post("/api/auth/login").send({ email: "nope", password: "" });

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
            message: "email: Invalid email address, password: Password is required",
            success: false,
            code: "VALIDATION_ERROR",
            details: {
                issues: [
                    { path: "email", message: "Invalid email address" },
                    { path: "password", message: "Password is required" },
                ],
            },
            correlationId: expect.any(String),
        });
    });

    it("a refine failure keeps its path and the strict body rejects unknown keys", async () => {
        const mismatch = await t.request.post("/api/auth/reset-password").send({
            email: "a@example.test",
            code: "123456",
            newPassword: "Password123",
            confirmPassword: "Password124",
        });
        expect(mismatch.status).toBe(400);
        expect(mismatch.body).toEqual(invalid("confirmPassword: Passwords do not match", "confirmPassword"));

        const strict = await t.request.post("/api/auth/refresh-token").send({ refreshToken: "abc", extra: 1 });
        expect(strict.status).toBe(400);
        expect(strict.body.code).toBe("VALIDATION_ERROR");
        expect(strict.body.details.issues).toHaveLength(1);
    });
});

describe("validation: query defaults", () => {
    it("applies page=1 and limit=20 when the query is empty", async () => {
        const user = await createUser();
        await t.db.models.Post.create({ userId: user.id, content: "mine" });

        const res = await t.request.get("/api/posts").set(user.auth);

        expect(res.status).toBe(200);
        expect(res.body.pagination).toEqual({ page: 1, limit: 20, total: 1, totalPages: 1, hasNextPage: false });
    });

    it("rejects an out-of-range query with the field paths", async () => {
        const user = await createUser();

        const res = await t.request.get("/api/posts?page=0&limit=51").set(user.auth);

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
            message: expect.stringContaining("page: "),
            success: false,
            code: "VALIDATION_ERROR",
            details: {
                issues: [
                    { path: "page", message: expect.any(String) },
                    { path: "limit", message: expect.any(String) },
                ],
            },
            correlationId: expect.any(String),
        });
    });
});

describe("validation: middleware contract", () => {
    const schema = z.object({ page: z.coerce.number().int().min(1).default(1) });

    it("never assigns req.query or req.body", async () => {
        const body = z.object({ n: z.coerce.number() });
        const { request } = miniApp((app) => {
            app.post("/echo", validate({ query: schema, body }), (req, res) => {
                res.json({
                    rawQuery: req.query,
                    rawBody: req.body,
                    query: input(req, "query", schema),
                    body: input(req, "body", body),
                });
            });
        });

        const res = await request.post("/echo?page=2").send({ n: "5" });

        expect(res.body).toEqual({ rawQuery: { page: "2" }, rawBody: { n: "5" }, query: { page: 2 }, body: { n: 5 } });

        const defaults = await request.post("/echo").send({ n: 1 });
        expect(defaults.body.rawQuery).toEqual({});
        expect(defaults.body.query).toEqual({ page: 1 });
    });

    it("input() without a validate call gives 500 VALIDATION_NOT_WIRED", async () => {
        const { request } = miniApp((app) => {
            app.get("/unwired", (req, res) => {
                res.json(input(req, "query", schema));
            });
        });

        const res = await request.get("/unwired");

        expect(res.status).toBe(500);
        expect(res.body).toEqual({
            message: "Validation is not wired for this route",
            success: false,
            code: "VALIDATION_NOT_WIRED",
            correlationId: expect.any(String),
        });
    });

    it("input() with another schema or another part gives 500 VALIDATION_NOT_WIRED", async () => {
        const other = z.object({ page: z.coerce.number().default(1) });
        const { request } = miniApp((app) => {
            app.get("/wrong", validate({ query: schema }), (req, res) => {
                res.json(input(req, "query", other));
            });
            app.get("/wrong-part", validate({ query: schema }), (req, res) => {
                res.json(input(req, "params", schema));
            });
        });

        for (const url of ["/wrong", "/wrong-part"]) {
            const res = await request.get(url);
            expect(res.status).toBe(500);
            expect(res.body).toEqual({
                message: "Validation is not wired for this route",
                success: false,
                code: "VALIDATION_NOT_WIRED",
                correlationId: expect.any(String),
            });
        }
    });
});

describe("validation: route table", () => {
    const NO_INPUT = new Set([
        "GET /api/auth/sessions",
        "POST /api/auth/logout",
        "POST /api/auth/logout-all",
        "GET /api/users/me",
        "GET /api/users/me/settings",
        "PATCH /api/users/me/profile-picture",
        "DELETE /api/users/me/profile-picture",
        "GET /api/notifications/unread-count",
        "PATCH /api/notifications/read-all",
    ]);

    const routes = routeTable(buildTestContainer());
    const key = (route: { method: string; path: string }) => `${route.method} ${route.path}`;

    it("finds the routes", () => {
        expect(routes.length).toBeGreaterThan(40);
    });

    it("every route that takes input has a validate call, and no-input routes have none", () => {
        const missing = routes.filter((r) => !NO_INPUT.has(key(r)) && r.validated.length === 0).map(key);
        const extra = routes.filter((r) => NO_INPUT.has(key(r)) && r.validated.length > 0).map(key);
        const stale = [...NO_INPUT].filter((entry) => !routes.some((r) => key(r) === entry));

        expect(missing).toEqual([]);
        expect(extra).toEqual([]);
        expect(stale).toEqual([]);
    });

    it("every route with a path param validates params", () => {
        const missing = routes.filter((r) => r.hasParams && !r.validated.includes("params")).map(key);

        expect(missing).toEqual([]);
    });
});
