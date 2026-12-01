import { Types } from "mongoose";
import { describe, expect, it, vi } from "vitest";
import { NotificationType } from "../../src/modules/notification/enum/enum.js";
import { expectError, settle, useTestApp } from "../helpers/app.js";
import { collectInvalidTokens, services } from "../helpers/internals.js";
import { createSession, createUser, TEST_PASSWORD, type TestUser } from "../helpers/users.js";

const t = useTestApp();
const { Session, Post, Notification } = t.db.models;

const token = (n: number): string => `fcm-device-token-${String(n).padStart(6, "0")}`;

interface Device {
    sessionId: string;
    refreshToken: string;
    auth: { Authorization: string };
}

const login = (user: TestUser, fcmToken?: string) =>
    t.request
        .post("/api/auth/login")
        .send({ email: user.email, password: user.password, ...(fcmToken ? { fcmToken } : {}) });

const loginDevice = async (user: TestUser, fcmToken?: string): Promise<Device> => {
    const res = await login(user, fcmToken);
    expect(res.status).toBe(200);
    const refreshToken: string = res.body.data.refreshToken;
    return {
        sessionId: refreshToken.split(".")[0] ?? "",
        refreshToken,
        auth: { Authorization: `Bearer ${res.body.data.accessToken}` },
    };
};

const userTokens = async (user: TestUser): Promise<string[]> => (await t.db.user(user.id))?.fcmTokens ?? [];

const sessionToken = (device: { sessionId: string }) => t.db.sessionToken(device.sessionId);

const registerDevice = (device: { auth: { Authorization: string } }, value: string) =>
    t.request.post("/api/users/me/devices").set(device.auth).send({ token: value });

describe("fcm: token at login", () => {
    it("stores the token on the user and on the new session", async () => {
        const me = await createUser();

        const device = await loginDevice(me, token(1));

        expect(await userTokens(me)).toEqual([token(1)]);
        expect(await sessionToken(device)).toBe(token(1));
        expect(await sessionToken(me)).toBeUndefined();
    });

    it("stores the token for a Google login too", async () => {
        t.fakes.google.register("g-token", { email: "gina@example.test", sub: "g-sub", given_name: "Gina" });

        const res = await t.request.post("/api/auth/google").send({ idToken: "g-token", fcmToken: token(7) });

        expect(res.status).toBe(200);
        const user = await t.db.models.User.findOne({ email: "gina@example.test" }).select("+fcmTokens").lean();
        expect(user?.fcmTokens).toEqual([token(7)]);
        const sessionId = String(res.body.data.refreshToken).split(".")[0] ?? "";
        expect(await t.db.sessionToken(sessionId)).toBe(token(7));
    });

    it("logs in without a token and stores nothing", async () => {
        const me = await createUser();

        const device = await loginDevice(me);

        expect(await userTokens(me)).toEqual([]);
        expect(await sessionToken(device)).toBeUndefined();
    });

    it.each([
        ["too short", "short"],
        ["too long", "x".repeat(4097)],
        ["not a string", 12345678901234567890],
    ])("rejects a token that is %s and creates no session", async (_label, bad) => {
        const me = await createUser();

        const res = await t.request.post("/api/auth/login").send({ email: me.email, password: me.password, fcmToken: bad });

        expectError(res, 400, "VALIDATION_ERROR");
        expect(res.body.details.issues[0].path).toBe("fcmToken");
        expect(await t.db.sessionCount(me.id)).toBe(1);
    });

    it("still logs in when attaching the token fails, and logs nothing sensitive", async () => {
        const me = await createUser();
        vi.spyOn(services(t.container).devices, "attach").mockRejectedValue(new Error("database is down"));

        const res = await login(me, token(1));

        expect(res.status).toBe(200);
        expect(await userTokens(me)).toEqual([]);
        expect(await t.db.sessionCount(me.id)).toBe(2);
        await vi.waitFor(async () => expect(await Notification.countDocuments({ recipientId: me.id })).toBe(1));
    });
});

describe("fcm: token ownership", () => {
    it("removes a token from user A and from A's session when user B registers the same token", async () => {
        const alice = await createUser();
        const bob = await createUser();
        const aliceDevice = await loginDevice(alice, token(1));
        expect(await userTokens(alice)).toEqual([token(1)]);

        const bobDevice = await loginDevice(bob, token(1));

        expect(await userTokens(alice)).toEqual([]);
        expect(await sessionToken(aliceDevice)).toBeUndefined();
        expect(await userTokens(bob)).toEqual([token(1)]);
        expect(await sessionToken(bobDevice)).toBe(token(1));
    });

    it("also takes the token from another user through POST /users/me/devices", async () => {
        const alice = await createUser();
        const bob = await createUser();
        const aliceDevice = await loginDevice(alice, token(1));

        expect((await registerDevice(bob, token(1))).status).toBe(200);

        expect(await userTokens(alice)).toEqual([]);
        expect(await sessionToken(aliceDevice)).toBeUndefined();
        expect(await userTokens(bob)).toEqual([token(1)]);
        expect(await sessionToken(bob)).toBe(token(1));
    });

    it("moves the token to the newest session when the same user logs in again with it", async () => {
        const me = await createUser();
        const first = await loginDevice(me, token(1));

        const second = await loginDevice(me, token(1));

        expect(await userTokens(me)).toEqual([token(1)]);
        expect(await sessionToken(first)).toBeUndefined();
        expect(await sessionToken(second)).toBe(token(1));
    });

    it("leaves exactly one owner when two users send the same token at the same moment", async () => {
        const alice = await createUser();
        const bob = await createUser();

        const [a, b] = await Promise.all([login(alice, token(1)), login(bob, token(1))]);

        expect([a.status, b.status]).toEqual([200, 200]);
        const owners = [...(await userTokens(alice)), ...(await userTokens(bob))];
        expect(owners).toEqual([token(1)]);
        expect(await Session.countDocuments({ fcmToken: token(1) })).toBe(1);
    });

    it("keeps only the newest 10 tokens after 11 logins", async () => {
        const me = await createUser();

        for (let n = 1; n <= 11; n += 1) await loginDevice(me, token(n));

        const stored = await userTokens(me);
        expect(stored).toHaveLength(10);
        expect(stored[0]).toBe(token(2));
        expect(stored.at(-1)).toBe(token(11));
    });

    it("moves a repeated token to the newest position", async () => {
        const me = await createUser();
        const first = await loginDevice(me, token(1));
        await loginDevice(me, token(2));
        await loginDevice(me, token(3));

        expect((await registerDevice(first, token(1))).status).toBe(200);

        expect(await userTokens(me)).toEqual([token(2), token(3), token(1)]);
        expect(await sessionToken(first)).toBe(token(1));
    });

    it("treats a token that looks like a field path as plain text", async () => {
        const me = await createUser();
        const weird = "$fcmTokens-looks-like-a-field-path-0001";

        await loginDevice(me, weird);
        await loginDevice(me, token(2));
        await loginDevice(me, weird);

        expect(await userTokens(me)).toEqual([token(2), weird]);
    });

    it("POST /users/me/devices links the token to the current session and DELETE unlinks it", async () => {
        const me = await createUser();
        const other = await createSession(me);
        await t.request.post("/api/users/me/devices").set(other.auth).send({ token: token(2) });

        expect((await registerDevice(me, token(1))).status).toBe(200);
        expect(await sessionToken(me)).toBe(token(1));

        const removed = await t.request.delete("/api/users/me/devices").set(me.auth).send({ token: token(1) });

        expect(removed.status).toBe(200);
        expect(await userTokens(me)).toEqual([token(2)]);
        expect(await sessionToken(me)).toBeUndefined();
        expect(await sessionToken(other)).toBe(token(2));
    });

    it("DELETE /users/me/devices does not touch another user's session that has the same token value", async () => {
        const alice = await createUser();
        const bob = await createUser();
        const bobDevice = await loginDevice(bob, token(1));

        await t.request.delete("/api/users/me/devices").set(alice.auth).send({ token: token(1) });

        expect(await sessionToken(bobDevice)).toBe(token(1));
        expect(await userTokens(bob)).toEqual([token(1)]);
    });

    it("rolls the whole attach back when the session no longer exists", async () => {
        const alice = await createUser();
        const bob = await createUser();
        await loginDevice(alice, token(1));

        await expect(services(t.container).devices.attach(bob.id, String(new Types.ObjectId()), token(1))).rejects.toMatchObject({
            code: "SESSION_REVOKED",
        });

        expect(await userTokens(alice)).toEqual([token(1)]);
        expect(await userTokens(bob)).toEqual([]);
        expect(await Session.countDocuments({ fcmToken: token(1) })).toBe(1);
    });
});

describe("fcm: revoking sessions removes their tokens", () => {
    it("logout removes only the current session's token and leaves the other session's token", async () => {
        const me = await createUser();
        const first = await loginDevice(me, token(1));
        const second = await loginDevice(me, token(2));

        const res = await t.request.post("/api/auth/logout").set(first.auth);

        expect(res.status).toBe(200);
        expect(await userTokens(me)).toEqual([token(2)]);
        expect(await sessionToken(second)).toBe(token(2));
        expect(await Session.findById(first.sessionId).lean()).toBeNull();
        expect(await t.db.sessionCount(me.id)).toBe(2);
    });

    it("stops pushes to a device after logout", async () => {
        const owner = await createUser();
        const commenter = await createUser();
        const device = await loginDevice(owner, token(1));
        const post = await Post.create({ userId: owner.id, content: "hello" });

        await t.request.post("/api/auth/logout").set(device.auth);
        const res = await t.request.post(`/api/posts/${String(post._id)}/comments`).set(commenter.auth).send({ content: "hi" });

        expect(res.status).toBe(201);
        await settle(150);
        expect(t.fakes.push.sent).toHaveLength(0);
        expect(await Notification.countDocuments({ recipientId: owner.id, type: NotificationType.COMMENT })).toBe(1);
    });

    it("logout-all removes every token of the user and nobody else's", async () => {
        const me = await createUser();
        const other = await createUser();
        const first = await loginDevice(me, token(1));
        await loginDevice(me, token(2));
        const otherDevice = await loginDevice(other, token(3));

        const res = await t.request.post("/api/auth/logout-all").set(first.auth);

        expect(res.status).toBe(200);
        expect(await userTokens(me)).toEqual([]);
        expect(await userTokens(other)).toEqual([token(3)]);
        expect(await sessionToken(otherDevice)).toBe(token(3));
    });

    it("revoking another session removes that session's token only", async () => {
        const me = await createUser();
        const keep = await loginDevice(me, token(1));
        const target = await loginDevice(me, token(2));

        const res = await t.request.delete(`/api/auth/sessions/${target.sessionId}`).set(keep.auth);

        expect(res.status).toBe(200);
        expect(await userTokens(me)).toEqual([token(1)]);
        expect(await sessionToken(keep)).toBe(token(1));
    });

    it("revoking an unknown session gives 404 and touches no token", async () => {
        const me = await createUser();
        const device = await loginDevice(me, token(1));
        const stranger = await createUser();
        const foreign = await loginDevice(stranger, token(2));

        const res = await t.request.delete(`/api/auth/sessions/${foreign.sessionId}`).set(device.auth);

        expectError(res, 404, "SESSION_NOT_FOUND");
        expect(await userTokens(me)).toEqual([token(1)]);
        expect(await userTokens(stranger)).toEqual([token(2)]);
        expect(await sessionToken(foreign)).toBe(token(2));
    });

    it("change-password revokes the other sessions' tokens and keeps the current one", async () => {
        const me = await createUser();
        const current = await loginDevice(me, token(1));
        const other = await loginDevice(me, token(2));

        const res = await t.request
            .patch("/api/users/me/password")
            .set(current.auth)
            .send({ currentPassword: TEST_PASSWORD, newPassword: "NewPassword456", confirmPassword: "NewPassword456" });

        expect(res.status).toBe(200);
        expect(res.body.data.otherSessionsRevoked).toBe(2);
        expect(await userTokens(me)).toEqual([token(1)]);
        expect(await sessionToken(current)).toBe(token(1));
        expect(await Session.findById(other.sessionId).lean()).toBeNull();
    });

    it("reset-password removes every token of the user", async () => {
        const me = await createUser();
        await loginDevice(me, token(1));
        await loginDevice(me, token(2));

        await t.request.post("/api/auth/forgot-password").send({ email: me.email });
        await vi.waitFor(() => expect(t.fakes.mail.to(me.email)).toHaveLength(1));
        const res = await t.request.post("/api/auth/reset-password").send({
            email: me.email,
            code: t.fakes.mail.lastCodeFor(me.email),
            newPassword: "ResetPassword789",
            confirmPassword: "ResetPassword789",
        });

        expect(res.status).toBe(200);
        expect(await userTokens(me)).toEqual([]);
        expect(await t.db.sessionCount(me.id)).toBe(0);
    });

    it("refresh-token reuse revokes the session and its token", async () => {
        const me = await createUser();
        const device = await loginDevice(me, token(1));
        const keep = await loginDevice(me, token(2));
        const rotated = await t.request.post("/api/auth/refresh-token").send({ refreshToken: device.refreshToken });
        expect(rotated.status).toBe(200);

        const reuse = await t.request.post("/api/auth/refresh-token").send({ refreshToken: device.refreshToken });

        expectError(reuse, 401, "INVALID_REFRESH_TOKEN");
        expect(await Session.findById(device.sessionId).lean()).toBeNull();
        expect(await userTokens(me)).toEqual([token(2)]);
        expect(await sessionToken(keep)).toBe(token(2));
    });

    it("Google login on an unverified local account revokes the old sessions' tokens (M1)", async () => {
        const squatter = await createUser({ email: "victim@example.test", isVerified: false });
        await t.request.post("/api/users/me/devices").set(squatter.auth).send({ token: token(1) });
        expect(await userTokens(squatter)).toEqual([token(1)]);
        t.fakes.google.register("victim-token", { email: "victim@example.test", sub: "google-victim" });

        const res = await t.request.post("/api/auth/google").send({ idToken: "victim-token", fcmToken: token(2) });

        expect(res.status).toBe(200);
        expect(await userTokens(squatter)).toEqual([token(2)]);
        expect(await Session.countDocuments({ fcmToken: token(1) })).toBe(0);
    });

    it("removes a token the push provider rejects from the user and from the session", async () => {
        const owner = await createUser();
        const commenter = await createUser();
        const phone = await loginDevice(owner, token(1));
        const tablet = await loginDevice(owner, token(2));
        const post = await Post.create({ userId: owner.id, content: "hello" });
        t.fakes.push.rejectToken(token(1));

        await t.request.post(`/api/posts/${String(post._id)}/comments`).set(commenter.auth).send({ content: "hi" });

        await vi.waitFor(async () => expect(await userTokens(owner)).toEqual([token(2)]));
        expect(await sessionToken(phone)).toBeUndefined();
        expect(await sessionToken(tablet)).toBe(token(2));
    });
});

describe("fcm: provider error classification (M8)", () => {
    const ok = { success: true } as const;
    const fail = (code: string) => ({ success: false, error: { code } });

    it("always treats unregistered and invalid-registration tokens as dead", () => {
        const batch = ["a", "b", "c"];

        expect(
            collectInvalidTokens(batch, [
                fail("messaging/registration-token-not-registered"),
                fail("messaging/invalid-registration-token"),
                fail("messaging/internal-error"),
            ])
        ).toEqual(["a", "b"]);
    });

    it("treats invalid-argument as a dead token only when another token in the batch succeeded", () => {
        expect(collectInvalidTokens(["a", "b"], [fail("messaging/invalid-argument"), ok])).toEqual(["a"]);
    });

    it("keeps every token when the whole batch fails with invalid-argument (a payload bug)", () => {
        expect(
            collectInvalidTokens(["a", "b", "c"], [
                fail("messaging/invalid-argument"),
                fail("messaging/invalid-argument"),
                fail("messaging/invalid-argument"),
            ])
        ).toEqual([]);
    });

    it("keeps a single token that fails with invalid-argument", () => {
        expect(collectInvalidTokens(["a"], [fail("messaging/invalid-argument")])).toEqual([]);
    });
});
