import { MulterError } from "multer";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import { useTestApp, settle } from "./helpers/app.js";
import { png } from "./helpers/files.js";
import { callErrorHandler, miniApp, miniAppWithEnv } from "./helpers/mini-app.js";
import { createUser, signAccessToken } from "./helpers/users.js";

const t = useTestApp();

const shape = (message: string, code: string, extra: Record<string, unknown> = {}) => ({
    message,
    success: false,
    code,
    ...extra,
    correlationId: expect.any(String),
});

describe("errors: request parsing", () => {
    it("bad JSON gives 400 INVALID_JSON", async () => {
        const res = await t.request.post("/api/auth/login").set("Content-Type", "application/json").send("{bad");

        expect(res.status).toBe(400);
        expect(res.body).toEqual(shape("Request body is not valid JSON", "INVALID_JSON"));
    });

    it("a body over the limit gives 413 PAYLOAD_TOO_LARGE", async () => {
        const res = await t.request.post("/api/auth/login").send({ email: "a@example.test", password: "x".repeat(150_000) });

        expect(res.status).toBe(413);
        expect(res.body).toEqual(shape("Request body is too large", "PAYLOAD_TOO_LARGE"));
    });

    it("a file over the multer limit gives 413 FILE_TOO_LARGE", async () => {
        const user = await createUser();
        const big = Buffer.concat([png(), Buffer.alloc(5 * 1024 * 1024)]);

        const res = await t.request
            .patch("/api/users/me/profile-picture")
            .set(user.auth)
            .attach("image", big, { filename: "big.png", contentType: "image/png" });

        expect(res.status).toBe(413);
        expect(res.body).toEqual(shape("File is too large", "FILE_TOO_LARGE", { details: { maxBytes: 5 * 1024 * 1024 } }));
    });

    it("the global handler maps a raw MulterError", async () => {
        const { request } = miniApp((app) => {
            app.get("/size", () => {
                throw new MulterError("LIMIT_FILE_SIZE");
            });
            app.get("/unexpected", () => {
                throw new MulterError("LIMIT_UNEXPECTED_FILE", "image");
            });
        });

        const size = await request.get("/size");
        expect(size.status).toBe(413);
        expect(size.body).toEqual(shape("File is too large", "FILE_TOO_LARGE"));

        const unexpected = await request.get("/unexpected");
        expect(unexpected.status).toBe(400);
        expect(unexpected.body).toEqual(shape("Unexpected file field", "INVALID_UPLOAD"));
    });
});

describe("errors: tokens", () => {
    it("a forged JWT gives 401 INVALID_TOKEN", async () => {
        const forged = jwt.sign({ sub: "x", sid: "y", type: "access" }, "another-secret-0123456789abcdefghijkl");

        const res = await t.request.get("/api/users/me").set("Authorization", `Bearer ${forged}`);

        expect(res.status).toBe(401);
        expect(res.body).toEqual(shape("Invalid access token", "INVALID_TOKEN"));
    });

    it("an expired JWT gives 401 TOKEN_EXPIRED", async () => {
        const user = await createUser();
        const expired = signAccessToken(user.id, user.sessionId, -60);

        const res = await t.request.get("/api/users/me").set("Authorization", `Bearer ${expired}`);

        expect(res.status).toBe(401);
        expect(res.body).toEqual(shape("Access token expired", "TOKEN_EXPIRED"));
    });

    it("the global handler maps raw JWT errors thrown anywhere", async () => {
        const { request } = miniApp((app) => {
            app.get("/expired", () => {
                throw new jwt.TokenExpiredError("jwt expired", new Date());
            });
            app.get("/invalid", () => {
                throw new jwt.JsonWebTokenError("jwt malformed");
            });
        });

        const expired = await request.get("/expired");
        expect(expired.status).toBe(401);
        expect(expired.body).toEqual(shape("Access token expired", "TOKEN_EXPIRED"));

        const invalid = await request.get("/invalid");
        expect(invalid.status).toBe(401);
        expect(invalid.body).toEqual(shape("Invalid access token", "INVALID_TOKEN"));
    });
});

describe("errors: database errors", () => {
    it("maps CastError and BSONError to 400 INVALID_ID", async () => {
        const { request } = miniApp((app) => {
            app.get("/cast", () => {
                throw Object.assign(new Error("Cast to ObjectId failed"), { name: "CastError", path: "_id" });
            });
            app.get("/bson", () => {
                throw Object.assign(new Error("bad bson"), { name: "BSONError" });
            });
        });

        const cast = await request.get("/cast");
        expect(cast.status).toBe(400);
        expect(cast.body).toEqual(shape("Invalid _id", "INVALID_ID"));

        const bson = await request.get("/bson");
        expect(bson.status).toBe(400);
        expect(bson.body).toEqual(shape("Invalid value", "INVALID_ID"));
    });

    it("maps a duplicate key to 409 DUPLICATE_KEY", async () => {
        const { request } = miniApp((app) => {
            app.get("/dup", () => {
                throw Object.assign(new Error("E11000"), { code: 11000, keyValue: { email: "a@b.c" } });
            });
        });

        const res = await request.get("/dup");

        expect(res.status).toBe(409);
        expect(res.body).toEqual(shape("This email is already in use", "DUPLICATE_KEY"));
    });

    it("maps a Mongoose ValidationError to 400 with details.fields", async () => {
        const { request } = miniApp((app) => {
            app.get("/invalid", () => {
                throw Object.assign(new Error("invalid"), {
                    name: "ValidationError",
                    errors: { content: { message: "A post needs text" } },
                });
            });
        });

        const res = await request.get("/invalid");

        expect(res.status).toBe(400);
        expect(res.body).toEqual(
            shape("A post needs text", "VALIDATION_ERROR", { details: { fields: { content: "A post needs text" } } })
        );
    });

    it("a real Mongoose model validation error reaches the client as 400", async () => {
        const { Post } = t.db.models;
        const { request } = miniApp((app) => {
            app.get("/model", async () => {
                await Post.create({ userId: "000000000000000000000001" });
            });
        });

        const res = await request.get("/model");

        expect(res.status).toBe(400);
        expect(res.body).toEqual(
            shape("A post needs text or at least one attachment", "VALIDATION_ERROR", {
                details: { fields: { content: "A post needs text or at least one attachment" } },
            })
        );
    });
});

describe("errors: unknown errors", () => {
    const leaky = () => Object.assign(new Error("db password is hunter2"), { details: { secret: "hunter2" } });

    it("in production gives 500 with no stack and no details", async () => {
        const request = await miniAppWithEnv({ NODE_ENV: "production" }, (app) => {
            app.get("/boom", () => {
                throw leaky();
            });
        });

        const res = await request.get("/boom");

        expect(res.status).toBe(500);
        expect(res.body).toEqual(shape("Something went wrong", "INTERNAL_ERROR"));
        expect(JSON.stringify(res.body)).not.toContain("hunter2");
    });

    it("outside production includes the stack but still no details", async () => {
        const { request } = miniApp((app) => {
            app.get("/boom", () => {
                throw leaky();
            });
        });

        const res = await request.get("/boom");

        expect(res.status).toBe(500);
        expect(res.body).toEqual(shape("Something went wrong", "INTERNAL_ERROR", { stack: expect.any(String) }));
    });

    it("a thrown non-Error value gives the same 500", async () => {
        const request = await miniAppWithEnv({ NODE_ENV: "production" }, (app) => {
            app.get("/string", () => {
                throw "just a string";
            });
        });

        const res = await request.get("/string");

        expect(res.status).toBe(500);
        expect(res.body).toEqual(shape("Something went wrong", "INTERNAL_ERROR"));
    });
});

describe("errors: not found", () => {
    it("an unknown route gives 404 ROUTE_NOT_FOUND with the correlationId from the header", async () => {
        const res = await t.request.get("/api/nope").set("X-Correlation-ID", "client-correlation-1");

        expect(res.status).toBe(404);
        expect(res.body).toEqual({
            message: "Route GET /api/nope not found",
            success: false,
            code: "ROUTE_NOT_FOUND",
            correlationId: "client-correlation-1",
        });
        expect(res.headers["x-correlation-id"]).toBe("client-correlation-1");
    });

    it("the webhook 404 (no secret configured) has a correlationId", async () => {
        const request = await miniAppWithEnv({ UPLOAD_WEBHOOK_SECRET: "" }, (app, { uploadWebhookGuard }) => {
            app.post("/api/users/profile-picture/webhook", uploadWebhookGuard, (_req, res) => {
                res.json({ reached: true });
            });
        });

        const res = await request.post("/api/users/profile-picture/webhook").send({ key: "k" });

        expect(res.status).toBe(404);
        expect(res.body).toEqual({
            message: "Route POST /api/users/profile-picture/webhook not found",
            success: false,
            code: "ROUTE_NOT_FOUND",
            correlationId: res.headers["x-correlation-id"],
        });
        expect(res.body.correlationId).toEqual(expect.any(String));
    });
});

describe("errors: after headers were sent", () => {
    it("hands the error to Express instead of writing a second response", () => {
        const status = vi.fn();
        const json = vi.fn();
        const res = { headersSent: true, status, json, setHeader: vi.fn() };
        const error = new Error("late failure");

        const next = callErrorHandler(error, res);

        expect(next).toHaveBeenCalledWith(error);
        expect(status).not.toHaveBeenCalled();
        expect(json).not.toHaveBeenCalled();
    });

    it("the server survives a failure after a partial response", async () => {
        const { request } = miniApp((app) => {
            app.get("/partial", (_req, res, next) => {
                res.status(200);
                res.write("partial");
                setImmediate(() => next(new Error("failed after headers were sent")));
            });
            app.get("/ok", (_req, res) => {
                res.json({ ok: true });
            });
        });

        await request.get("/partial").then(
            () => undefined,
            () => undefined
        );
        await settle();

        const res = await request.get("/ok");
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ok: true });
    });
});
