import { describe, expect, it, vi } from "vitest";
import { env } from "../../src/lib/config/env.js";
import { Provider } from "../../src/modules/auth/enum/enum.js";
import { generateToken } from "../../src/pkg/utils/token.js";
import { hmacHash, sha256 } from "../../src/pkg/utils/hash.js";
import { advanceTime, expectError, useTestApp } from "../helpers/app.js";
import { createSession, createUser, signAccessToken, TEST_PASSWORD } from "../helpers/users.js";

const t = useTestApp();
const { User, Session, Otp } = t.db.models;

const account = {
    userName: "newbie",
    email: "newbie@example.test",
    password: "Password123",
    confirmPassword: "Password123",
};

const cookiesOf = (res: { headers: Record<string, unknown> }): string[] =>
    (res.headers["set-cookie"] as string[] | undefined) ?? [];

const register = (body: Record<string, unknown> = account) => t.request.post("/api/auth/register").send(body);

const login = (email: string, password: string) => t.request.post("/api/auth/login").send({ email, password });

const registerAndVerify = async (): Promise<string> => {
    await register();
    const code = t.fakes.mail.lastCodeFor(account.email);
    const res = await t.request.post("/api/auth/verify-account").send({ email: account.email, code });
    expect(res.status).toBe(200);
    return code;
};

describe("auth: register", () => {
    it("creates an unverified account and emails a hashed OTP", async () => {
        const res = await register();

        expect(res.status).toBe(201);
        expect(res.body.success).toBe(true);
        expect(res.body.data.user.email).toBe(account.email);
        expect(res.body.data.user.isVerified).toBe(false);
        expect(JSON.stringify(res.body)).not.toContain("argon2");
        expect(res.body.data.user.password).toBeUndefined();
        expect(res.body.data.verification.codeExpiresInMinutes).toBe(10);
        expect(res.body.data.verification.email).not.toBe(account.email);

        const stored = await User.findOne({ email: account.email }).select("+password").lean();
        expect(stored?.userName).toBe("newbie");
        expect(stored?.isVerified).toBe(false);
        expect(stored?.provider).toBe(Provider.LOCAL);
        expect(stored?.password).toMatch(/^\$argon2id\$/);
        expect(stored?.password).not.toBe(account.password);

        const mails = t.fakes.mail.to(account.email);
        expect(mails).toHaveLength(1);
        expect(mails[0]?.subject).toBe("Verify your email");

        const code = t.fakes.mail.lastCodeFor(account.email);
        expect(code).toMatch(/^\d{6}$/);
        const otp = await Otp.findOne({ email: account.email }).lean();
        expect(otp?.purpose).toBe("verify-email");
        expect(otp?.attempts).toBe(0);
        expect(otp?.codeHash).not.toContain(code);
        expect(otp?.codeHash).toBe(hmacHash(`${account.email}:verify-email:${code}`, env.tokens.otpSecret));
    });

    it("rejects a duplicate email with 409 USER_EXISTS and creates nothing", async () => {
        await createUser({ email: account.email });

        const res = await register();

        expectError(res, 409, "USER_EXISTS");
        expect(await User.countDocuments({ email: account.email })).toBe(1);
        expect(t.fakes.mail.sent).toHaveLength(0);
    });

    it("rejects a duplicate username with 409 USERNAME_TAKEN", async () => {
        await createUser({ userName: "newbie", email: "someone.else@example.test" });

        const res = await register();

        expectError(res, 409, "USERNAME_TAKEN");
        expect(await User.countDocuments({})).toBe(1);
        expect(t.fakes.mail.sent).toHaveLength(0);
    });

    it.each([
        ["too short", "Pass1"],
        ["no uppercase letter", "password123"],
        ["no lowercase letter", "PASSWORD123"],
        ["no number", "PasswordOnly"],
    ])("rejects a weak password (%s) with 400 and creates nothing", async (_label, password) => {
        const res = await register({ ...account, password, confirmPassword: password });

        expectError(res, 400, "VALIDATION_ERROR");
        expect(await User.countDocuments({})).toBe(0);
        expect(t.fakes.mail.sent).toHaveLength(0);
    });

    it("rejects mismatching passwords and unknown fields", async () => {
        const mismatch = await register({ ...account, confirmPassword: "Different123" });
        expectError(mismatch, 400, "VALIDATION_ERROR");

        const extra = await register({ ...account, isVerified: true });
        expectError(extra, 400, "VALIDATION_ERROR");

        expect(await User.countDocuments({})).toBe(0);
    });

    it("still creates the account when the email can't be sent, and removes the OTP", async () => {
        t.fakes.mail.failNext();

        const res = await register();

        expect(res.status).toBe(201);
        expect(res.body.data.verification).toBeNull();
        expect(await User.countDocuments({ email: account.email })).toBe(1);
        expect(await Otp.countDocuments({ email: account.email })).toBe(0);
    });
});

describe("auth: verification", () => {
    it("verifies the account with the emailed code and consumes the OTP", async () => {
        await register();
        const code = t.fakes.mail.lastCodeFor(account.email);

        const res = await t.request.post("/api/auth/verify-account").send({ email: account.email, code });

        expect(res.status).toBe(200);
        expect(res.body.data.isVerified).toBe(true);
        expect((await User.findOne({ email: account.email }).lean())?.isVerified).toBe(true);
        expect(await Otp.countDocuments({ email: account.email })).toBe(0);

        const again = await t.request.post("/api/auth/verify-account").send({ email: account.email, code });
        expectError(again, 400, "ALREADY_VERIFIED");
    });

    it("a wrong code decrements attemptsLeft and counts the attempt", async () => {
        await register();
        const real = t.fakes.mail.lastCodeFor(account.email);
        const wrong = real === "000000" ? "111111" : "000000";

        const first = await t.request.post("/api/auth/verify-account").send({ email: account.email, code: wrong });
        expectError(first, 400, "INVALID_OTP");
        expect(first.body.details.attemptsLeft).toBe(4);
        expect((await Otp.findOne({ email: account.email }).lean())?.attempts).toBe(1);

        const second = await t.request.post("/api/auth/verify-account").send({ email: account.email, code: wrong });
        expect(second.body.details.attemptsLeft).toBe(3);
        expect((await Otp.findOne({ email: account.email }).lean())?.attempts).toBe(2);
        expect((await User.findOne({ email: account.email }).lean())?.isVerified).toBe(false);
    });

    it("the 5th wrong code returns 429, removes the OTP and the right code no longer works", async () => {
        await register();
        const real = t.fakes.mail.lastCodeFor(account.email);
        const wrong = real === "000000" ? "111111" : "000000";

        for (let attempt = 1; attempt <= 4; attempt += 1) {
            const res = await t.request.post("/api/auth/verify-account").send({ email: account.email, code: wrong });
            expect(res.status).toBe(400);
        }
        const last = await t.request.post("/api/auth/verify-account").send({ email: account.email, code: wrong });
        expectError(last, 429, "OTP_ATTEMPTS_EXCEEDED");
        expect(await Otp.countDocuments({ email: account.email })).toBe(0);

        const right = await t.request.post("/api/auth/verify-account").send({ email: account.email, code: real });
        expectError(right, 400, "OTP_EXPIRED");
        expect((await User.findOne({ email: account.email }).lean())?.isVerified).toBe(false);
    });

    it("an expired code is rejected", async () => {
        await register();
        const code = t.fakes.mail.lastCodeFor(account.email);
        await Otp.updateOne({ email: account.email }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

        const res = await t.request.post("/api/auth/verify-account").send({ email: account.email, code });

        expectError(res, 400, "OTP_EXPIRED");
        expect((await User.findOne({ email: account.email }).lean())?.isVerified).toBe(false);
    });

    it("rejects a malformed code", async () => {
        const res = await t.request.post("/api/auth/verify-account").send({ email: account.email, code: "12ab" });
        expectError(res, 400, "VALIDATION_ERROR");
    });

    it("resending after the cooldown replaces the code and the old code stops working", async () => {
        await register();
        const oldCode = t.fakes.mail.lastCodeFor(account.email);

        advanceTime(61_000);
        const resend = await t.request.post("/api/auth/resend-verification").send({ email: account.email });
        expect(resend.status).toBe(200);

        await vi.waitFor(() => expect(t.fakes.mail.to(account.email)).toHaveLength(2));
        const newCode = t.fakes.mail.lastCodeFor(account.email);

        if (newCode !== oldCode) {
            const stale = await t.request.post("/api/auth/verify-account").send({ email: account.email, code: oldCode });
            expectError(stale, 400, "INVALID_OTP");
        }
        const fresh = await t.request.post("/api/auth/verify-account").send({ email: account.email, code: newCode });
        expect(fresh.status).toBe(200);
    });

    it("resend answers the same and sends nothing for unknown or already verified emails", async () => {
        await createUser({ email: "verified@example.test" });

        const unknown = await t.request.post("/api/auth/resend-verification").send({ email: "nobody@example.test" });
        const verified = await t.request.post("/api/auth/resend-verification").send({ email: "verified@example.test" });

        expect(unknown.status).toBe(200);
        expect(verified.status).toBe(200);
        expect(unknown.body.message).toBe(verified.body.message);
        expect(t.fakes.mail.sent).toHaveLength(0);
        expect(await Otp.countDocuments({})).toBe(0);
    });

    it("login before verification returns 403 EMAIL_NOT_VERIFIED and creates no session", async () => {
        await register();

        const res = await login(account.email, account.password);

        expectError(res, 403, "EMAIL_NOT_VERIFIED");
        expect(await Session.countDocuments({})).toBe(0);
    });
});

describe("auth: login", () => {
    it("sets HttpOnly cookies, returns tokens and stores a hashed refresh token in a new session", async () => {
        await registerAndVerify();
        const stored = await User.findOne({ email: account.email }).lean();
        expect(stored?.lastLoginAt).toBeUndefined();

        const res = await login(account.email, account.password).set("User-Agent", "vitest-agent");

        expect(res.status).toBe(200);
        expect(res.body.data.tokenType).toBe("Bearer");
        expect(res.body.data.accessToken).toEqual(expect.any(String));
        expect(res.body.data.user.email).toBe(account.email);
        expect(res.body.data.user.password).toBeUndefined();

        const cookies = cookiesOf(res);
        const access = cookies.find((cookie) => cookie.startsWith("access_token="));
        const refresh = cookies.find((cookie) => cookie.startsWith("refresh_token="));
        expect(access).toContain("HttpOnly");
        expect(refresh).toContain("HttpOnly");
        expect(refresh).toContain("Path=/api/auth");

        const refreshToken: string = res.body.data.refreshToken;
        const [sessionId, secret] = refreshToken.split(".");
        const session = await Session.findById(sessionId).lean();
        expect(String(session?.user)).toBe(String(stored?._id));
        expect(session?.refreshTokenHash).toBe(sha256(secret ?? ""));
        expect(session?.refreshTokenHash).not.toContain(secret ?? "");
        expect(session?.userAgent).toBe("vitest-agent");
        expect(session?.ip).toEqual(expect.any(String));
        expect(session?.expiresAt.getTime()).toBeGreaterThan(Date.now());
        expect((await User.findOne({ email: account.email }).lean())?.lastLoginAt).toBeInstanceOf(Date);

        const me = await t.request.get("/api/users/me").set("Authorization", `Bearer ${res.body.data.accessToken}`);
        expect(me.status).toBe(200);
        expect(me.body.data.email).toBe(account.email);
    });

    it("answers the same 401 for a wrong password and an unknown email", async () => {
        const user = await createUser();

        const unknown = await login("ghost@example.test", "Wrong12345");
        expect(t.fakes.cache.keys().filter((key) => key.startsWith("auth:"))).toHaveLength(0);
        const wrongPassword = await login(user.email, "Wrong12345");

        expectError(wrongPassword, 401, "INVALID_CREDENTIALS");
        expectError(unknown, 401, "INVALID_CREDENTIALS");
        expect(unknown.body.message).toBe(wrongPassword.body.message);
        expect(unknown.body.details).toBeUndefined();
    });

    it("the 5th wrong password locks the account, sets the Redis lock and emails the owner", async () => {
        const user = await createUser();

        for (let attempt = 1; attempt <= 4; attempt += 1) {
            const res = await login(user.email, "Wrong12345");
            expectError(res, 401, "INVALID_CREDENTIALS");
            expect(res.body.details.attemptsLeft).toBe(5 - attempt);
        }
        expect(t.fakes.cache.has(`auth:login-lock:${user.id}`)).toBe(false);

        const locked = await login(user.email, "Wrong12345");

        expectError(locked, 429, "ACCOUNT_LOCKED");
        expect(Number(locked.headers["retry-after"])).toBe(900);
        expect(t.fakes.cache.has(`auth:login-lock:${user.id}`)).toBe(true);
        expect(t.fakes.cache.has(`auth:login-failures:${user.id}`)).toBe(false);
        await vi.waitFor(() =>
            expect(t.fakes.mail.withSubject(user.email, "Suspicious login attempts on your account")).toHaveLength(1)
        );

        const stillLocked = await login(user.email, TEST_PASSWORD);
        expectError(stillLocked, 429, "ACCOUNT_LOCKED");
    });

    it("the lock expires after 15 minutes", async () => {
        const user = await createUser();
        for (let attempt = 1; attempt <= 5; attempt += 1) await login(user.email, "Wrong12345");
        expect((await login(user.email, TEST_PASSWORD)).status).toBe(429);

        advanceTime(16 * 60 * 1000);
        const res = await login(user.email, TEST_PASSWORD);

        expect(res.status).toBe(200);
        expect(t.fakes.cache.has(`auth:login-lock:${user.id}`)).toBe(false);
    });

    it("a successful login resets the failed-attempt counter", async () => {
        const user = await createUser();
        await login(user.email, "Wrong12345");
        await login(user.email, "Wrong12345");
        expect(t.fakes.cache.value(`auth:login-failures:${user.id}`)).toBe("2");

        const ok = await login(user.email, TEST_PASSWORD);

        expect(ok.status).toBe(200);
        expect(t.fakes.cache.has(`auth:login-failures:${user.id}`)).toBe(false);
    });

    it("does not lock when the cache is unavailable (fails open)", async () => {
        const user = await createUser();
        t.fakes.cache.setReady(false);

        for (let attempt = 1; attempt <= 6; attempt += 1) {
            expectError(await login(user.email, "Wrong12345"), 401, "INVALID_CREDENTIALS");
        }

        expect((await login(user.email, TEST_PASSWORD)).status).toBe(200);
    });

    it("rejects deleted accounts and tells Google-only accounts to use Google", async () => {
        const deleted = await createUser({ isDeleted: true });
        expectError(await login(deleted.email, TEST_PASSWORD), 403, "ACCOUNT_DELETED");

        const google = await createUser({ provider: Provider.GOOGLE, withPassword: false });
        expectError(await login(google.email, TEST_PASSWORD), 400, "GOOGLE_ACCOUNT");
    });

    it("validates the body", async () => {
        expectError(await login("not-an-email", "x"), 400, "VALIDATION_ERROR");
        expectError(await t.request.post("/api/auth/login").send({ email: "a@b.test" }), 400, "VALIDATION_ERROR");
    });
});

describe("auth: access guard", () => {
    it("rejects requests without a token", async () => {
        expectError(await t.request.get("/api/users/me"), 401, "NO_TOKEN");
    });

    it("rejects garbage, wrong-secret and wrong-type tokens", async () => {
        const user = await createUser();

        expectError(await t.request.get("/api/users/me").set("Authorization", "Bearer garbage"), 401, "INVALID_TOKEN");

        const foreign = generateToken({ sub: user.id, sid: user.sessionId, type: "access" }, "x".repeat(40), 900);
        expectError(await t.request.get("/api/users/me").set("Authorization", `Bearer ${foreign}`), 401, "INVALID_TOKEN");

        const refreshTyped = generateToken(
            { sub: user.id, sid: user.sessionId, type: "refresh" },
            env.tokens.accessSecret,
            900
        );
        expectError(
            await t.request.get("/api/users/me").set("Authorization", `Bearer ${refreshTyped}`),
            401,
            "INVALID_TOKEN"
        );
    });

    it("rejects an expired access token with TOKEN_EXPIRED", async () => {
        const user = await createUser();
        const expired = signAccessToken(user.id, user.sessionId, -60);

        expectError(await t.request.get("/api/users/me").set("Authorization", `Bearer ${expired}`), 401, "TOKEN_EXPIRED");
    });

    it("accepts the access token from the cookie", async () => {
        const user = await createUser();

        const res = await t.request.get("/api/users/me").set("Cookie", [`access_token=${user.accessToken}`]);

        expect(res.status).toBe(200);
    });

    it("rejects a valid token whose session expired or whose account was deleted", async () => {
        const expiredSession = await createUser();
        await Session.updateOne({ _id: expiredSession.sessionId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
        expectError(await t.request.get("/api/users/me").set(expiredSession.auth), 401, "SESSION_REVOKED");

        const deleted = await createUser();
        await User.updateOne({ _id: deleted.id }, { $set: { isDeleted: true } });
        expectError(await t.request.get("/api/users/me").set(deleted.auth), 401, "ACCOUNT_NOT_FOUND");
    });
});

describe("auth: refresh", () => {
    it("rotates the refresh token, updates the stored hash and the new tokens work", async () => {
        const user = await createUser();
        const before = await Session.findById(user.sessionId).lean();

        const res = await t.request.post("/api/auth/refresh-token").send({ refreshToken: user.refreshToken });

        expect(res.status).toBe(200);
        const next: string = res.body.data.refreshToken;
        expect(next).not.toBe(user.refreshToken);
        expect(next.split(".")[0]).toBe(user.sessionId);
        expect(cookiesOf(res).some((cookie) => cookie.startsWith("refresh_token="))).toBe(true);

        const after = await Session.findById(user.sessionId).lean();
        expect(after?.refreshTokenHash).toBe(sha256(next.split(".")[1] ?? ""));
        expect(after?.refreshTokenHash).not.toBe(before?.refreshTokenHash);

        const me = await t.request.get("/api/users/me").set("Authorization", `Bearer ${res.body.data.accessToken}`);
        expect(me.status).toBe(200);
    });

    it("accepts the refresh token from the cookie", async () => {
        const user = await createUser();

        const res = await t.request.post("/api/auth/refresh-token").set("Cookie", [`refresh_token=${user.refreshToken}`]);

        expect(res.status).toBe(200);
        expect(res.body.data.refreshToken).not.toBe(user.refreshToken);
    });

    it("reusing an old refresh token revokes the whole session", async () => {
        const user = await createUser();
        const rotated = await t.request.post("/api/auth/refresh-token").send({ refreshToken: user.refreshToken });
        expect(rotated.status).toBe(200);

        const reuse = await t.request.post("/api/auth/refresh-token").send({ refreshToken: user.refreshToken });

        expectError(reuse, 401, "INVALID_REFRESH_TOKEN");
        expect(await Session.countDocuments({ _id: user.sessionId })).toBe(0);

        const newest = await t.request.post("/api/auth/refresh-token").send({ refreshToken: rotated.body.data.refreshToken });
        expectError(newest, 401, "INVALID_REFRESH_TOKEN");
        expectError(await t.request.get("/api/users/me").set(user.auth), 401, "SESSION_REVOKED");
    });

    it("rejects malformed, unknown and expired refresh tokens without touching other sessions", async () => {
        const user = await createUser();

        expectError(await t.request.post("/api/auth/refresh-token").send({ refreshToken: "garbage" }), 401, "INVALID_REFRESH_TOKEN");
        expectError(await t.request.post("/api/auth/refresh-token").send({}), 401, "INVALID_REFRESH_TOKEN");
        expectError(
            await t.request.post("/api/auth/refresh-token").send({ refreshToken: `${"a".repeat(24)}.secret` }),
            401,
            "INVALID_REFRESH_TOKEN"
        );

        await Session.updateOne({ _id: user.sessionId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
        expectError(
            await t.request.post("/api/auth/refresh-token").send({ refreshToken: user.refreshToken }),
            401,
            "INVALID_REFRESH_TOKEN"
        );
    });

    it("rejects unknown body fields", async () => {
        const res = await t.request.post("/api/auth/refresh-token").send({ refreshToken: "x.y", extra: 1 });
        expectError(res, 400, "VALIDATION_ERROR");
    });

    it("kills the session when the account is no longer active", async () => {
        const user = await createUser();
        await User.updateOne({ _id: user.id }, { $set: { isDeleted: true } });

        const res = await t.request.post("/api/auth/refresh-token").send({ refreshToken: user.refreshToken });

        expectError(res, 401, "INVALID_REFRESH_TOKEN");
        expect(await Session.countDocuments({ _id: user.sessionId })).toBe(0);
    });
});

describe("auth: logout and sessions", () => {
    it("logout deletes the session, clears the cookies and the access token is revoked at once", async () => {
        const user = await createUser();
        const other = await createSession(user);

        const res = await t.request.post("/api/auth/logout").set(user.auth);

        expect(res.status).toBe(200);
        expect(await Session.countDocuments({ _id: user.sessionId })).toBe(0);
        expect(await Session.countDocuments({ _id: other.sessionId })).toBe(1);
        const cleared = cookiesOf(res);
        expect(cleared.some((cookie) => cookie.startsWith("access_token=;"))).toBe(true);
        expect(cleared.some((cookie) => cookie.startsWith("refresh_token=;"))).toBe(true);

        expectError(await t.request.get("/api/users/me").set(user.auth), 401, "SESSION_REVOKED");
        expect((await t.request.get("/api/users/me").set(other.auth)).status).toBe(200);
    });

    it("logout requires authentication", async () => {
        expectError(await t.request.post("/api/auth/logout"), 401, "NO_TOKEN");
    });

    it("logout-all deletes every session of the user and none of anyone else's", async () => {
        const user = await createUser();
        const second = await createSession(user);
        const third = await createSession(user);
        const stranger = await createUser();

        const res = await t.request.post("/api/auth/logout-all").set(user.auth);

        expect(res.status).toBe(200);
        expect(res.body.data.revokedSessions).toBe(3);
        expect(await t.db.sessionCount(user.id)).toBe(0);
        expect(await t.db.sessionCount(stranger.id)).toBe(1);
        expectError(await t.request.get("/api/users/me").set(second.auth), 401, "SESSION_REVOKED");
        expectError(await t.request.get("/api/users/me").set(third.auth), 401, "SESSION_REVOKED");
        expect((await t.request.get("/api/users/me").set(stranger.auth)).status).toBe(200);
    });

    it("lists only my sessions and marks the current one", async () => {
        const user = await createUser();
        const second = await createSession(user);
        await createUser();

        const res = await t.request.get("/api/auth/sessions").set(user.auth);

        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(2);
        const current = res.body.data.filter((item: { isCurrent: boolean }) => item.isCurrent);
        expect(current).toHaveLength(1);
        expect(current[0]._id).toBe(user.sessionId);
        expect(res.body.data.map((item: { _id: string }) => item._id)).toContain(second.sessionId);
        expect(JSON.stringify(res.body)).not.toContain("refreshTokenHash");
    });

    it("revokes another session of mine and keeps the current one", async () => {
        const user = await createUser();
        const second = await createSession(user);

        const res = await t.request.delete(`/api/auth/sessions/${second.sessionId}`).set(user.auth);

        expect(res.status).toBe(200);
        expect(await Session.countDocuments({ _id: second.sessionId })).toBe(0);
        expect(await Session.countDocuments({ _id: user.sessionId })).toBe(1);
        expectError(await t.request.get("/api/users/me").set(second.auth), 401, "SESSION_REVOKED");
    });

    it("revoking my current session clears the cookies", async () => {
        const user = await createUser();

        const res = await t.request.delete(`/api/auth/sessions/${user.sessionId}`).set(user.auth);

        expect(res.status).toBe(200);
        expect(cookiesOf(res).some((cookie) => cookie.startsWith("access_token=;"))).toBe(true);
        expect(await Session.countDocuments({ _id: user.sessionId })).toBe(0);
    });

    it("can't revoke someone else's session: 404 and the session survives", async () => {
        const user = await createUser();
        const stranger = await createUser();

        const res = await t.request.delete(`/api/auth/sessions/${stranger.sessionId}`).set(user.auth);

        expectError(res, 404, "SESSION_NOT_FOUND");
        expect(await Session.countDocuments({ _id: stranger.sessionId })).toBe(1);
        expectError(await t.request.delete("/api/auth/sessions/not-an-id").set(user.auth), 400, "VALIDATION_ERROR");
    });
});

describe("auth: forgot and reset password", () => {
    it("sends a reset code only to existing accounts, with the same answer for both", async () => {
        const user = await createUser();

        const known = await t.request.post("/api/auth/forgot-password").send({ email: user.email });
        const unknown = await t.request.post("/api/auth/forgot-password").send({ email: "ghost@example.test" });

        expect(known.status).toBe(200);
        expect(unknown.status).toBe(200);
        expect(known.body.message).toBe(unknown.body.message);
        await vi.waitFor(() => expect(t.fakes.mail.to(user.email)).toHaveLength(1));
        expect(t.fakes.mail.to(user.email)).toHaveLength(1);
        expect(t.fakes.mail.to(user.email)[0]?.subject).toBe("Password reset code");
        expect(t.fakes.mail.to("ghost@example.test")).toHaveLength(0);
        expect((await Otp.findOne({ email: user.email }).lean())?.purpose).toBe("reset-password");
        expect(await Otp.countDocuments({ email: "ghost@example.test" })).toBe(0);
    });

    it("resets the password, revokes every session, clears the login lock and emails a notice", async () => {
        const user = await createUser();
        const second = await createSession(user);
        for (let attempt = 1; attempt <= 5; attempt += 1) await login(user.email, "Wrong12345");
        expect(t.fakes.cache.has(`auth:login-lock:${user.id}`)).toBe(true);

        await t.request.post("/api/auth/forgot-password").send({ email: user.email });
        await vi.waitFor(() => expect(t.fakes.mail.withSubject(user.email, "Password reset code")).toHaveLength(1));
        const code = t.fakes.mail.lastCodeFor(user.email);
        const before = await t.db.user(user.id);

        const res = await t.request
            .post("/api/auth/reset-password")
            .send({ email: user.email, code, newPassword: "BrandNew123", confirmPassword: "BrandNew123" });

        expect(res.status).toBe(200);
        const after = await t.db.user(user.id);
        expect(after?.password).not.toBe(before?.password);
        expect(after?.passwordChangedAt).toBeInstanceOf(Date);
        expect(await t.db.sessionCount(user.id)).toBe(0);
        expect(await Otp.countDocuments({ email: user.email })).toBe(0);
        expect(t.fakes.cache.has(`auth:login-lock:${user.id}`)).toBe(false);
        expectError(await t.request.get("/api/users/me").set(user.auth), 401, "SESSION_REVOKED");
        expectError(await t.request.get("/api/users/me").set(second.auth), 401, "SESSION_REVOKED");

        expect((await login(user.email, "BrandNew123")).status).toBe(200);
        expectError(await login(user.email, TEST_PASSWORD), 401, "INVALID_CREDENTIALS");
        await vi.waitFor(() =>
            expect(t.fakes.mail.withSubject(user.email, "Your password was changed")).toHaveLength(1)
        );
    });

    it("does not email a password-changed notice when the owner turned email notifications off", async () => {
        const user = await createUser({ emailNotifications: false });
        await t.request.post("/api/auth/forgot-password").send({ email: user.email });
        await vi.waitFor(() => expect(t.fakes.mail.to(user.email)).toHaveLength(1));
        const code = t.fakes.mail.lastCodeFor(user.email);

        const res = await t.request
            .post("/api/auth/reset-password")
            .send({ email: user.email, code, newPassword: "BrandNew123", confirmPassword: "BrandNew123" });

        expect(res.status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(t.fakes.mail.withSubject(user.email, "Your password was changed")).toHaveLength(0);
    });

    it("a wrong reset code is rejected, counted and leaves the password and sessions alone", async () => {
        const user = await createUser();
        await t.request.post("/api/auth/forgot-password").send({ email: user.email });
        await vi.waitFor(() => expect(t.fakes.mail.to(user.email)).toHaveLength(1));
        const real = t.fakes.mail.lastCodeFor(user.email);
        const wrong = real === "000000" ? "111111" : "000000";
        const before = await t.db.user(user.id);

        const res = await t.request
            .post("/api/auth/reset-password")
            .send({ email: user.email, code: wrong, newPassword: "BrandNew123", confirmPassword: "BrandNew123" });

        expectError(res, 400, "INVALID_OTP");
        expect(res.body.details.attemptsLeft).toBe(4);
        expect((await t.db.user(user.id))?.password).toBe(before?.password);
        expect(await t.db.sessionCount(user.id)).toBe(1);
    });

    it("an email-verification code can't be used to reset a password", async () => {
        await register();
        const verifyCode = t.fakes.mail.lastCodeFor(account.email);

        const res = await t.request
            .post("/api/auth/reset-password")
            .send({ email: account.email, code: verifyCode, newPassword: "BrandNew123", confirmPassword: "BrandNew123" });

        expectError(res, 400, "OTP_EXPIRED");
        expect(await Otp.countDocuments({ email: account.email, purpose: "verify-email" } as never)).toBe(1);
    });

    it("validates the new password", async () => {
        const user = await createUser();
        await t.request.post("/api/auth/forgot-password").send({ email: user.email });
        await vi.waitFor(() => expect(t.fakes.mail.to(user.email)).toHaveLength(1));
        const code = t.fakes.mail.lastCodeFor(user.email);

        const weak = await t.request
            .post("/api/auth/reset-password")
            .send({ email: user.email, code, newPassword: "weak", confirmPassword: "weak" });
        const mismatch = await t.request
            .post("/api/auth/reset-password")
            .send({ email: user.email, code, newPassword: "BrandNew123", confirmPassword: "Other12345" });

        expectError(weak, 400, "VALIDATION_ERROR");
        expectError(mismatch, 400, "VALIDATION_ERROR");
        expect(await Otp.countDocuments({ email: user.email })).toBe(1);
    });
});

describe("auth: Google sign-in", () => {
    it("creates a verified Google user with no password and opens a session", async () => {
        t.fakes.google.register("google-token-1", { email: "Gina@Example.test", sub: "google-sub-1", given_name: "Gina" });

        const res = await t.request.post("/api/auth/google").send({ idToken: "google-token-1" });

        expect(res.status).toBe(200);
        expect(res.body.data.isNewUser).toBe(true);
        expect(res.body.data.user.email).toBe("gina@example.test");
        expect(res.body.data.user.userName).toMatch(/^gina\d{4}$/);
        expect(res.body.data.user.password).toBeUndefined();
        expect(res.body.data.user.googleId).toBeUndefined();

        const stored = await User.findOne({ email: "gina@example.test" }).select("+password +googleId").lean();
        expect(stored?.provider).toBe(Provider.GOOGLE);
        expect(stored?.isVerified).toBe(true);
        expect(stored?.googleId).toBe("google-sub-1");
        expect(stored?.password).toBeUndefined();
        expect(await t.db.sessionCount(String(stored?._id))).toBe(1);
        expect(cookiesOf(res).some((cookie) => cookie.startsWith("access_token="))).toBe(true);

        const me = await t.request.get("/api/users/me").set("Authorization", `Bearer ${res.body.data.accessToken}`);
        expect(me.status).toBe(200);
    });

    it("links Google to an existing verified account instead of creating a second one", async () => {
        const user = await createUser({ email: "linked@example.test" });
        t.fakes.google.register("google-token-2", { email: "linked@example.test", sub: "google-sub-2" });

        const res = await t.request.post("/api/auth/google").send({ idToken: "google-token-2" });

        expect(res.status).toBe(200);
        expect(res.body.data.isNewUser).toBe(false);
        expect(res.body.data.user._id).toBe(user.id);
        expect(await User.countDocuments({})).toBe(1);
        const stored = await User.findById(user.id).select("+googleId").lean();
        expect(stored?.googleId).toBe("google-sub-2");
        expect(stored?.isVerified).toBe(true);
        expect(await t.db.sessionCount(user.id)).toBe(2);
    });

    it("rejects an unverified Google email, an unknown token and a deleted account", async () => {
        t.fakes.google.register("unverified", { email: "x@example.test", sub: "s1", email_verified: false });
        expectError(await t.request.post("/api/auth/google").send({ idToken: "unverified" }), 401, "GOOGLE_EMAIL_NOT_VERIFIED");
        expectError(await t.request.post("/api/auth/google").send({ idToken: "unknown" }), 401, "INVALID_GOOGLE_TOKEN");

        await createUser({ email: "gone@example.test", isDeleted: true });
        t.fakes.google.register("deleted", { email: "gone@example.test", sub: "s2" });
        expectError(await t.request.post("/api/auth/google").send({ idToken: "deleted" }), 403, "ACCOUNT_DELETED");

        expect(await User.countDocuments({ email: "x@example.test" })).toBe(0);
        expectError(await t.request.post("/api/auth/google").send({}), 400, "VALIDATION_ERROR");
    });
});
