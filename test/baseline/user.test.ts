import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Provider } from "../../src/modules/auth/enum/enum.js";
import { FollowStatus } from "../../src/modules/user/enum/enum.js";
import { expectError, settle, useTestApp } from "../helpers/app.js";
import { fakeImage, image, png, video } from "../helpers/files.js";
import { createSession, createUser, seedFollow, TEST_PASSWORD, type TestUser } from "../helpers/users.js";
import { TEST_WEBHOOK_SECRET } from "../setup/env.js";

const t = useTestApp();
const { User, Session, Follow } = t.db.models;

const UPLOAD_DIR = path.join(os.tmpdir(), "social-app-uploads");
const tempFileCount = (): number => fs.readdirSync(UPLOAD_DIR).length;

const profileKey = (user: TestUser, extension = "png"): string =>
    `social-app/users/${user.id}/profile/${crypto.randomUUID()}.${extension}`;

const profileKeyPattern = (user: TestUser): RegExp =>
    new RegExp(`^social-app/users/${user.id}/profile/[0-9a-f-]{36}\\.png$`);

describe("users: me", () => {
    it("returns my profile without secrets and with the pending request count", async () => {
        const me = await createUser();
        const requester = await createUser();
        await seedFollow(requester, me, { status: FollowStatus.PENDING });

        const res = await t.request.get("/api/users/me").set(me.auth);

        expect(res.status).toBe(200);
        expect(res.body.data.email).toBe(me.email);
        expect(res.body.data.pendingFollowRequests).toBe(1);
        expect(res.body.data.profilePicture).toBeNull();
        for (const secret of ["password", "googleId", "fcmTokens"]) expect(res.body.data[secret]).toBeUndefined();
    });

    it("requires authentication", async () => {
        expectError(await t.request.get("/api/users/me"), 401, "NO_TOKEN");
        expectError(await t.request.patch("/api/users/me").send({ bio: "x" }), 401, "NO_TOKEN");
    });

    it("updates the profile fields and stores them", async () => {
        const me = await createUser();

        const res = await t.request.patch("/api/users/me").set(me.auth).send({
            userName: "Fresh.Name",
            bio: "  hello there  ",
            phoneNumber: "+201234567890",
            gender: 1,
            dob: "1990-05-17",
        });

        expect(res.status).toBe(200);
        expect(res.body.data.userName).toBe("fresh.name");
        const stored = await User.findById(me.id).lean();
        expect(stored?.userName).toBe("fresh.name");
        expect(stored?.bio).toBe("hello there");
        expect(stored?.phoneNumber).toBe("+201234567890");
        expect(stored?.gender).toBe(1);
        expect(stored?.dob?.toISOString().slice(0, 10)).toBe("1990-05-17");
    });

    it("clears nullable fields with null", async () => {
        const me = await createUser();
        await t.request.patch("/api/users/me").set(me.auth).send({ phoneNumber: "+201234567890", gender: 0, dob: "1990-05-17" });

        const res = await t.request.patch("/api/users/me").set(me.auth).send({ phoneNumber: null, gender: null, dob: null });

        expect(res.status).toBe(200);
        const stored = await User.findById(me.id).lean();
        expect(stored?.phoneNumber).toBeUndefined();
        expect(stored?.gender).toBeUndefined();
        expect(stored?.dob).toBeUndefined();
    });

    it("rejects a username that another user already has and changes nothing", async () => {
        const me = await createUser();
        await createUser({ userName: "taken.name" });

        const res = await t.request.patch("/api/users/me").set(me.auth).send({ userName: "Taken.Name", bio: "new bio" });

        expectError(res, 409, "USERNAME_TAKEN");
        const stored = await User.findById(me.id).lean();
        expect(stored?.userName).toBe(me.userName);
        expect(stored?.bio).toBe("");
    });

    it("lets me keep my own username", async () => {
        const me = await createUser();

        const res = await t.request.patch("/api/users/me").set(me.auth).send({ userName: me.userName, bio: "same name" });

        expect(res.status).toBe(200);
        expect((await User.findById(me.id).lean())?.bio).toBe("same name");
    });

    it.each([
        ["an empty body", {}],
        ["an unknown field", { email: "other@example.test" }],
        ["a protected field", { followersCount: 1000 }],
        ["an invalid username", { userName: "no spaces" }],
        ["a too short username", { userName: "ab" }],
        ["a bio over 160 characters", { bio: "x".repeat(161) }],
        ["an invalid phone number", { phoneNumber: "12" }],
        ["a date of birth in the future", { dob: "2999-01-01" }],
        ["an invalid gender", { gender: 5 }],
    ])("rejects %s with 400", async (_label, body) => {
        const me = await createUser();

        const res = await t.request.patch("/api/users/me").set(me.auth).send(body);

        expectError(res, 400, "VALIDATION_ERROR");
        const stored = await User.findById(me.id).lean();
        expect(stored?.followersCount).toBe(0);
        expect(stored?.email).toBe(me.email);
    });
});

describe("users: settings", () => {
    it("returns the defaults and saves changes", async () => {
        const me = await createUser();

        const initial = await t.request.get("/api/users/me/settings").set(me.auth);
        expect(initial.body.data).toEqual({ isPrivate: false, emailNotifications: true, pushNotifications: true });

        const res = await t.request.patch("/api/users/me/settings").set(me.auth).send({ isPrivate: true, emailNotifications: false });

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ isPrivate: true, emailNotifications: false, acceptedFollowRequests: 0 });
        const stored = await User.findById(me.id).lean();
        expect(stored?.settings).toEqual({ isPrivate: true, emailNotifications: false, pushNotifications: true });
    });

    it.each([
        ["an empty body", {}],
        ["an unknown setting", { theme: "dark" }],
        ["a non-boolean value", { isPrivate: "yes" }],
    ])("rejects %s with 400", async (_label, body) => {
        const me = await createUser();
        const res = await t.request.patch("/api/users/me/settings").set(me.auth).send(body);
        expectError(res, 400, "VALIDATION_ERROR");
    });

    it("switching to public accepts every pending request and fixes the counters", async () => {
        const me = await createUser({ isPrivate: true });
        const first = await createUser();
        const second = await createUser();
        expect((await t.request.post(`/api/users/${me.id}/follow`).set(first.auth)).status).toBe(202);
        expect((await t.request.post(`/api/users/${me.id}/follow`).set(second.auth)).status).toBe(202);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 0 });

        const res = await t.request.patch("/api/users/me/settings").set(me.auth).send({ isPrivate: false });

        expect(res.status).toBe(200);
        expect(res.body.data.acceptedFollowRequests).toBe(2);
        expect(await Follow.countDocuments({ following: me.id, status: FollowStatus.PENDING })).toBe(0);
        const accepted = await Follow.find({ following: me.id }).lean();
        expect(accepted).toHaveLength(2);
        for (const follow of accepted) {
            expect(follow.status).toBe(FollowStatus.ACCEPTED);
            expect(follow.acceptedAt).toBeInstanceOf(Date);
        }
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 2, followingCount: 0 });
        expect(await t.db.counters(first.id)).toEqual({ followersCount: 0, followingCount: 1 });
        expect(await t.db.counters(second.id)).toEqual({ followersCount: 0, followingCount: 1 });
    });

    it("switching to private keeps the existing followers", async () => {
        const me = await createUser();
        const follower = await createUser();
        await t.request.post(`/api/users/${me.id}/follow`).set(follower.auth);

        const res = await t.request.patch("/api/users/me/settings").set(me.auth).send({ isPrivate: true });

        expect(res.status).toBe(200);
        expect(res.body.data.acceptedFollowRequests).toBe(0);
        expect((await t.db.follow(follower.id, me.id))?.status).toBe(FollowStatus.ACCEPTED);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 1, followingCount: 0 });
    });
});

describe("users: change password", () => {
    const change = (user: TestUser, body: Record<string, unknown>) =>
        t.request.patch("/api/users/me/password").set(user.auth).send(body);

    it("changes the password, revokes the other sessions and keeps the current one", async () => {
        const me = await createUser();
        const otherDevice = await createSession(me);
        const before = await t.db.user(me.id);

        const res = await change(me, {
            currentPassword: TEST_PASSWORD,
            newPassword: "BrandNew123",
            confirmPassword: "BrandNew123",
        });

        expect(res.status).toBe(200);
        expect(res.body.data.otherSessionsRevoked).toBe(1);
        const after = await t.db.user(me.id);
        expect(after?.password).not.toBe(before?.password);
        expect(after?.passwordChangedAt).toBeInstanceOf(Date);
        expect(await Session.countDocuments({ user: me.id })).toBe(1);
        expect(await Session.countDocuments({ _id: me.sessionId })).toBe(1);
        expectError(await t.request.get("/api/users/me").set(otherDevice.auth), 401, "SESSION_REVOKED");
        expect((await t.request.get("/api/users/me").set(me.auth)).status).toBe(200);

        expect((await t.request.post("/api/auth/login").send({ email: me.email, password: "BrandNew123" })).status).toBe(200);
        expect((await t.request.post("/api/auth/login").send({ email: me.email, password: TEST_PASSWORD })).status).toBe(401);
        await vi.waitFor(() => expect(t.fakes.mail.withSubject(me.email, "Your password was changed")).toHaveLength(1));
    });

    it("requires the current password and checks it", async () => {
        const me = await createUser();
        const before = await t.db.user(me.id);

        expectError(await change(me, { newPassword: "BrandNew123", confirmPassword: "BrandNew123" }), 400, "PASSWORD_REQUIRED");
        expectError(
            await change(me, { currentPassword: "Wrong12345", newPassword: "BrandNew123", confirmPassword: "BrandNew123" }),
            400,
            "INVALID_CURRENT_PASSWORD"
        );
        expectError(
            await change(me, { currentPassword: TEST_PASSWORD, newPassword: TEST_PASSWORD, confirmPassword: TEST_PASSWORD }),
            400,
            "SAME_PASSWORD"
        );

        expect((await t.db.user(me.id))?.password).toBe(before?.password);
    });

    it("validates the new password", async () => {
        const me = await createUser();

        expectError(
            await change(me, { currentPassword: TEST_PASSWORD, newPassword: "weak", confirmPassword: "weak" }),
            400,
            "VALIDATION_ERROR"
        );
        expectError(
            await change(me, { currentPassword: TEST_PASSWORD, newPassword: "BrandNew123", confirmPassword: "Other12345" }),
            400,
            "VALIDATION_ERROR"
        );
    });

    it("lets a Google-only account set a first password without a current one", async () => {
        const me = await createUser({ provider: Provider.GOOGLE, withPassword: false });

        const res = await change(me, { newPassword: "BrandNew123", confirmPassword: "BrandNew123" });

        expect(res.status).toBe(200);
        expect((await t.db.user(me.id))?.password).toMatch(/^\$argon2id\$/);
    });

    it("does not email a notice when email notifications are off", async () => {
        const me = await createUser({ emailNotifications: false });

        await change(me, { currentPassword: TEST_PASSWORD, newPassword: "BrandNew123", confirmPassword: "BrandNew123" });
        await settle(150);

        expect(t.fakes.mail.to(me.email)).toHaveLength(0);
    });
});

describe("users: profile picture upload", () => {
    const upload = (user: TestUser, file: { buffer: Buffer; filename: string; contentType: string }) =>
        t.request
            .patch("/api/users/me/profile-picture")
            .set(user.auth)
            .attach("image", file.buffer, { filename: file.filename, contentType: file.contentType });

    it("stores the image in S3, saves its key and returns a signed URL", async () => {
        const me = await createUser();
        const file = image();

        const res = await upload(me, file);

        expect(res.status).toBe(200);
        const stored = await User.findById(me.id).lean();
        const key = stored?.profilePicture ?? "";
        expect(key).toMatch(profileKeyPattern(me));
        expect(t.fakes.cloud.keys()).toEqual([key]);
        expect(t.fakes.cloud.get(key)?.contentType).toBe("image/png");
        expect(t.fakes.cloud.get(key)?.body.equals(file.buffer)).toBe(true);

        const url = new URL(res.body.data.profilePicture);
        expect(url.pathname).toBe(`/download/${key}`);
        expect(url.searchParams.get("expires")).toBe("7200");
        const signedAt = new Date(url.searchParams.get("date") ?? "");
        expect([signedAt.getUTCMinutes(), signedAt.getUTCSeconds(), signedAt.getUTCMilliseconds()]).toEqual([0, 0, 0]);
        expect(res.body.data.profilePicture).not.toBe(key);
    });

    it("deletes the previous image when a new one is uploaded", async () => {
        const me = await createUser();
        await upload(me, image());
        const first = (await User.findById(me.id).lean())?.profilePicture ?? "";

        const res = await upload(me, image("second.png"));

        expect(res.status).toBe(200);
        const second = (await User.findById(me.id).lean())?.profilePicture ?? "";
        expect(second).not.toBe(first);
        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toEqual([second]));
    });

    it("removes the temporary upload file after the response", async () => {
        const me = await createUser();
        const before = tempFileCount();

        await upload(me, image());
        await upload(me, fakeImage());
        await settle(150);

        expect(tempFileCount()).toBe(before);
    });

    it("rejects content that isn't really an image (magic bytes) with 415 and stores nothing", async () => {
        const me = await createUser();

        const res = await upload(me, fakeImage());

        expectError(res, 415, "INVALID_FILE_CONTENT");
        expect(t.fakes.cloud.keys()).toHaveLength(0);
        expect((await User.findById(me.id).lean())?.profilePicture).toBeUndefined();
    });

    it("rejects unsupported types, videos, extra files and oversized files", async () => {
        const me = await createUser();

        const text = await upload(me, { buffer: Buffer.from("hi"), filename: "a.txt", contentType: "text/plain" });
        expectError(text, 415, "UNSUPPORTED_FILE_TYPE");

        const clip = await upload(me, video());
        expectError(clip, 415, "UNSUPPORTED_FILE_TYPE");

        const two = await t.request
            .patch("/api/users/me/profile-picture")
            .set(me.auth)
            .attach("image", png(), { filename: "a.png", contentType: "image/png" })
            .attach("image", png(), { filename: "b.png", contentType: "image/png" });
        expectError(two, 400, "INVALID_FILE_FIELD");

        const huge = await upload(me, {
            buffer: Buffer.concat([png(), Buffer.alloc(5 * 1024 * 1024)]),
            filename: "huge.png",
            contentType: "image/png",
        });
        expectError(huge, 413, "FILE_TOO_LARGE");

        expect(t.fakes.cloud.keys()).toHaveLength(0);
        expect((await User.findById(me.id).lean())?.profilePicture).toBeUndefined();
    });

    it("needs a file in the image field", async () => {
        const me = await createUser();
        const res = await t.request.patch("/api/users/me/profile-picture").set(me.auth);
        expectError(res, 400, "FILE_REQUIRED");
    });

    it("removes the picture from the user and from S3", async () => {
        const me = await createUser();
        await upload(me, image());
        expect(t.fakes.cloud.keys()).toHaveLength(1);

        const res = await t.request.delete("/api/users/me/profile-picture").set(me.auth);

        expect(res.status).toBe(200);
        expect(res.body.data.profilePicture).toBeNull();
        expect((await User.findById(me.id).lean())?.profilePicture).toBeUndefined();
        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toHaveLength(0));
    });

    it("requires authentication", async () => {
        const res = await t.request.patch("/api/users/me/profile-picture").attach("image", png(), { filename: "a.png", contentType: "image/png" });
        expectError(res, 401, "NO_TOKEN");
    });
});

describe("users: profile picture with a presigned upload", () => {
    const presign = (user: TestUser, body: Record<string, unknown>) =>
        t.request.post("/api/users/me/profile-picture/upload-url").set(user.auth).send(body);

    const confirm = (user: TestUser, key: string) =>
        t.request.post("/api/users/me/profile-picture/confirm").set(user.auth).send({ key });

    it("hands out an upload URL for a key inside my own profile folder", async () => {
        const me = await createUser();

        const res = await presign(me, { contentType: "image/png", size: 1234 });

        expect(res.status).toBe(201);
        expect(res.body.data.method).toBe("PUT");
        expect(res.body.data.key).toMatch(profileKeyPattern(me));
        expect(res.body.data.headers).toEqual({ "Content-Type": "image/png" });
        expect(res.body.data.expiresIn).toBe(300);
        expect(res.body.data.uploadUrl).toEqual(expect.any(String));
        expect(t.fakes.cloud.uploadUrlRequests).toEqual([
            { key: res.body.data.key, contentType: "image/png", contentLength: 1234, expiresInSeconds: 300 },
        ]);
        expect(t.fakes.cloud.keys()).toHaveLength(0);
    });

    it.each([
        ["an svg image", { contentType: "image/svg+xml", size: 100 }],
        ["a video", { contentType: "video/mp4", size: 100 }],
        ["a zero size", { contentType: "image/png", size: 0 }],
        ["a size over 5MB", { contentType: "image/png", size: 5 * 1024 * 1024 + 1 }],
        ["an unknown field", { contentType: "image/png", size: 100, key: "x" }],
    ])("rejects %s", async (_label, body) => {
        const me = await createUser();
        expectError(await presign(me, body), 400, "VALIDATION_ERROR");
        expect(t.fakes.cloud.uploadUrlRequests).toHaveLength(0);
    });

    it("confirms an uploaded image, replaces the old one and is idempotent", async () => {
        const me = await createUser();
        await t.request
            .patch("/api/users/me/profile-picture")
            .set(me.auth)
            .attach("image", png(), { filename: "old.png", contentType: "image/png" });
        const oldKey = (await User.findById(me.id).lean())?.profilePicture ?? "";

        const { body } = await presign(me, { contentType: "image/png", size: 100 });
        const key: string = body.data.key;
        t.fakes.cloud.put(key, png(), "image/png");

        const res = await confirm(me, key);

        expect(res.status).toBe(200);
        expect((await User.findById(me.id).lean())?.profilePicture).toBe(key);
        expect(new URL(res.body.data.profilePicture).pathname).toBe(`/download/${key}`);
        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toEqual([key]));
        expect(t.fakes.cloud.has(oldKey)).toBe(false);

        const again = await confirm(me, key);
        expect(again.status).toBe(200);
        expect(t.fakes.cloud.has(key)).toBe(true);
    });

    it("refuses a key that belongs to another user, another folder or isn't a generated key", async () => {
        const me = await createUser();
        const stranger = await createUser();
        t.fakes.cloud.put(profileKey(stranger), png(), "image/png");
        const before = await User.findById(me.id).lean();

        const foreign = await confirm(me, profileKey(stranger));
        expectError(foreign, 400, "INVALID_UPLOAD_KEY");

        const otherFolder = await confirm(me, `social-app/users/${me.id}/posts/${crypto.randomUUID()}.png`);
        expectError(otherFolder, 400, "INVALID_UPLOAD_KEY");

        const traversal = await confirm(me, `social-app/users/${me.id}/profile/../${stranger.id}/profile/x.png`);
        expectError(traversal, 400, "INVALID_UPLOAD_KEY");

        expect((await User.findById(me.id).lean())?.profilePicture).toBe(before?.profilePicture);
    });

    it("fails with 404 when nothing was uploaded to the key yet", async () => {
        const me = await createUser();

        const res = await confirm(me, profileKey(me));

        expectError(res, 404, "UPLOAD_NOT_FOUND");
        expect((await User.findById(me.id).lean())?.profilePicture).toBeUndefined();
    });

    it("rejects an uploaded file that isn't an image and deletes it", async () => {
        const me = await createUser();
        const key = profileKey(me);
        t.fakes.cloud.put(key, Buffer.from("definitely not an image"), "image/png");

        const res = await confirm(me, key);

        expectError(res, 415, "INVALID_FILE_CONTENT");
        expect((await User.findById(me.id).lean())?.profilePicture).toBeUndefined();
        await vi.waitFor(() => expect(t.fakes.cloud.has(key)).toBe(false));
    });
});

describe("users: profile picture webhook", () => {
    const webhook = (key: string, secret?: string) => {
        const req = t.request.post("/api/users/profile-picture/webhook");
        if (secret !== undefined) req.set("x-webhook-secret", secret);
        return req.send({ key });
    };

    it("rejects calls without the secret or with a wrong one", async () => {
        const me = await createUser();
        const key = profileKey(me);
        t.fakes.cloud.put(key, png(), "image/png");

        expectError(await webhook(key), 401, "INVALID_WEBHOOK_SECRET");
        expectError(await webhook(key, "wrong-secret-wrong-secret-wrong-secret"), 401, "INVALID_WEBHOOK_SECRET");

        expect((await User.findById(me.id).lean())?.profilePicture).toBeUndefined();
    });

    it("applies an uploaded profile picture when the secret is right", async () => {
        const me = await createUser();
        const key = profileKey(me);
        t.fakes.cloud.put(key, png(), "image/png");

        const res = await webhook(key, TEST_WEBHOOK_SECRET);

        expect(res.status).toBe(200);
        expect(res.body.data.applied).toBe(true);
        expect((await User.findById(me.id).lean())?.profilePicture).toBe(key);
    });

    it("ignores keys that aren't profile pictures or have no object", async () => {
        const me = await createUser();

        const notProfile = await webhook(`social-app/users/${me.id}/posts/${crypto.randomUUID()}.png`, TEST_WEBHOOK_SECRET);
        expect(notProfile.status).toBe(200);
        expect(notProfile.body.data).toEqual({ applied: false, reason: "not_a_profile_picture" });

        const missing = await webhook(profileKey(me), TEST_WEBHOOK_SECRET);
        expect(missing.status).toBe(200);
        expect(missing.body.data).toEqual({ applied: false, reason: "UPLOAD_NOT_FOUND" });

        expect((await User.findById(me.id).lean())?.profilePicture).toBeUndefined();
    });
});

describe("users: devices", () => {
    const token = (n: number): string => `fcm-device-token-${String(n).padStart(6, "0")}`;
    const add = (user: TestUser, value: string) => t.request.post("/api/users/me/devices").set(user.auth).send({ token: value });
    const tokensOf = async (user: TestUser): Promise<string[]> => (await t.db.user(user.id))?.fcmTokens ?? [];

    it("registers a device token", async () => {
        const me = await createUser();

        const res = await add(me, token(1));

        expect(res.status).toBe(200);
        expect(await tokensOf(me)).toEqual([token(1)]);
        const profile = await t.request.get("/api/users/me").set(me.auth);
        expect(profile.body.data.fcmTokens).toBeUndefined();
    });

    it("never stores the same token twice and moves a re-registered token to the end", async () => {
        const me = await createUser();

        await add(me, token(1));
        await add(me, token(2));
        await add(me, token(1));

        expect(await tokensOf(me)).toEqual([token(2), token(1)]);
    });

    it("keeps only the newest 10 tokens", async () => {
        const me = await createUser();

        for (let n = 1; n <= 12; n += 1) await add(me, token(n));

        const stored = await tokensOf(me);
        expect(stored).toHaveLength(10);
        expect(stored[0]).toBe(token(3));
        expect(stored.at(-1)).toBe(token(12));
    });

    it("removes one token and leaves the others", async () => {
        const me = await createUser();
        await add(me, token(1));
        await add(me, token(2));

        const res = await t.request.delete("/api/users/me/devices").set(me.auth).send({ token: token(1) });

        expect(res.status).toBe(200);
        expect(await tokensOf(me)).toEqual([token(2)]);

        const unknown = await t.request.delete("/api/users/me/devices").set(me.auth).send({ token: token(99) });
        expect(unknown.status).toBe(200);
        expect(await tokensOf(me)).toEqual([token(2)]);
    });

    it("validates the token and requires authentication", async () => {
        const me = await createUser();

        expectError(await add(me, "short"), 400, "VALIDATION_ERROR");
        expectError(await t.request.post("/api/users/me/devices").set(me.auth).send({ token: token(1), extra: 1 }), 400, "VALIDATION_ERROR");
        expectError(await t.request.post("/api/users/me/devices").send({ token: token(1) }), 401, "NO_TOKEN");
        expect(await tokensOf(me)).toEqual([]);
    });
});

describe("users: search", () => {
    const search = (query: string, viewer?: TestUser) => {
        const req = t.request.get("/api/users/search").query(query);
        return viewer ? req.set(viewer.auth) : req;
    };

    it("finds users by username prefix, excludes me, and orders by followers then name", async () => {
        const me = await createUser({ userName: "alicia" });
        const alice1 = await createUser({ userName: "alice1", followersCount: 5 });
        const alice2 = await createUser({ userName: "alice2", followersCount: 10 });
        await createUser({ userName: "alice0", followersCount: 5 });
        await createUser({ userName: "bob" });
        await createUser({ userName: "alice3", isVerified: false });
        await createUser({ userName: "alice4", isDeleted: true });

        const res = await search("q=ali", me);

        expect(res.status).toBe(200);
        const names = res.body.data.map((user: { userName: string }) => user.userName);
        expect(names).toEqual(["alice2", "alice0", "alice1"]);
        expect(res.body.data[0]._id).toBe(alice2.id);
        expect(res.body.data[2]._id).toBe(alice1.id);
        expect(res.body.pagination).toMatchObject({ page: 1, limit: 20, total: 3, totalPages: 1, hasNextPage: false });
        expect(JSON.stringify(res.body)).not.toContain("@example.test");
    });

    it("is case-insensitive, matches only the start of the name and escapes special characters", async () => {
        await createUser({ userName: "a.bc" });
        await createUser({ userName: "abbc" });
        await createUser({ userName: "xalice" });
        await createUser({ userName: "alice" });

        expect((await search("q=ALI")).body.data.map((u: { userName: string }) => u.userName)).toEqual(["alice"]);
        expect((await search("q=a.")).body.data.map((u: { userName: string }) => u.userName)).toEqual(["a.bc"]);
    });

    it("includes everyone for anonymous callers and shows my relationship to each result", async () => {
        const me = await createUser({ userName: "viewer" });
        const followed = await createUser({ userName: "sam1" });
        const requested = await createUser({ userName: "sam2", isPrivate: true });
        await createUser({ userName: "sam3" });
        await seedFollow(me, followed);
        await seedFollow(me, requested, { status: FollowStatus.PENDING });

        const res = await search("q=sam", me);
        const relationships = Object.fromEntries(
            res.body.data.map((user: { userName: string; relationship: string }) => [user.userName, user.relationship])
        );
        expect(relationships).toEqual({ sam1: "following", sam2: "requested", sam3: "none" });

        const anonymous = await search("q=view");
        expect(anonymous.body.data.map((user: { userName: string }) => user.userName)).toEqual(["viewer"]);
        expect(anonymous.body.data[0].relationship).toBe("none");
    });

    it("paginates", async () => {
        for (const name of ["page1", "page2", "page3"]) await createUser({ userName: name });

        const first = await search("q=page&limit=2&page=1");
        const second = await search("q=page&limit=2&page=2");

        expect(first.body.data).toHaveLength(2);
        expect(first.body.pagination).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2, hasNextPage: true });
        expect(second.body.data).toHaveLength(1);
        expect(second.body.pagination.hasNextPage).toBe(false);
    });

    it.each([["a missing query", ""], ["a blank query", "q=%20"], ["a too long query", `q=${"a".repeat(31)}`], ["a bad limit", "q=a&limit=51"]])(
        "rejects %s with 400",
        async (_label, query) => {
            expectError(await search(query), 400, "VALIDATION_ERROR");
        }
    );
});

describe("users: suggestions", () => {
    const suggestions = (viewer: TestUser, query = "") => t.request.get(`/api/users/suggestions${query}`).set(viewer.auth);

    it("ranks friends of friends by mutual count, then fills with popular users", async () => {
        const me = await createUser({ userName: "me.user" });
        const friendOne = await createUser({ userName: "friend.one" });
        const friendTwo = await createUser({ userName: "friend.two" });
        const both = await createUser({ userName: "both.know" });
        const one = await createUser({ userName: "one.knows" });
        const popularBig = await createUser({ userName: "popular.big", followersCount: 50 });
        const popularSmall = await createUser({ userName: "popular.small", followersCount: 30 });
        await createUser({ userName: "hidden.unverified", isVerified: false, followersCount: 99 });
        await createUser({ userName: "hidden.deleted", isDeleted: true, followersCount: 99 });

        await seedFollow(me, friendOne);
        await seedFollow(me, friendTwo);
        await seedFollow(friendOne, both);
        await seedFollow(friendTwo, both);
        await seedFollow(friendOne, one);

        const res = await suggestions(me, "?limit=4");

        expect(res.status).toBe(200);
        const rows = res.body.data as { user: { _id: string }; mutualCount: number; reason: string }[];
        expect(rows.map((row) => row.user._id)).toEqual([both.id, one.id, popularBig.id, popularSmall.id]);
        expect(rows.map((row) => row.mutualCount)).toEqual([2, 1, 0, 0]);
        expect(rows.map((row) => row.reason)).toEqual([
            "followed_by_people_you_follow",
            "followed_by_people_you_follow",
            "popular",
            "popular",
        ]);
    });

    it("never suggests me, people I already follow, unverified or deleted users", async () => {
        const me = await createUser({ userName: "me.user" });
        const followed = await createUser({ userName: "already.followed" });
        const stranger = await createUser({ userName: "stranger" });
        await createUser({ userName: "hidden.unverified", isVerified: false });
        await createUser({ userName: "hidden.deleted", isDeleted: true });
        await seedFollow(me, followed);

        const res = await suggestions(me);

        const ids = res.body.data.map((row: { user: { _id: string } }) => row.user._id);
        expect(ids).toEqual([stranger.id]);
    });

    it("validates the limit and requires authentication", async () => {
        const me = await createUser();

        expectError(await suggestions(me, "?limit=0"), 400, "VALIDATION_ERROR");
        expectError(await suggestions(me, "?limit=31"), 400, "VALIDATION_ERROR");
        expectError(await t.request.get("/api/users/suggestions"), 401, "NO_TOKEN");
    });
});

describe("users: public profiles", () => {
    it("shows the public fields and no private data", async () => {
        const target = await createUser({ userName: "public.person" });
        await t.request.patch("/api/users/me").set(target.auth).send({ bio: "my bio", phoneNumber: "+201234567890" });

        const res = await t.request.get(`/api/users/${target.id}`);

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
            _id: target.id,
            userName: "public.person",
            bio: "my bio",
            profilePicture: null,
            isPrivate: false,
            followersCount: 0,
            followingCount: 0,
            relationship: "none",
            followsYou: false,
            canViewConnections: true,
        });
        expect(res.body.data.joinedAt).toEqual(expect.any(String));
        const text = JSON.stringify(res.body);
        for (const secret of [target.email, "+201234567890", "password", "fcmTokens"]) expect(text).not.toContain(secret);
    });

    it("reflects my relationship to the person and whether they follow me", async () => {
        const me = await createUser();
        const target = await createUser();
        await seedFollow(me, target);
        await seedFollow(target, me);
        const pending = await createUser({ isPrivate: true });
        await seedFollow(me, pending, { status: FollowStatus.PENDING });

        const following = await t.request.get(`/api/users/${target.id}`).set(me.auth);
        expect(following.body.data).toMatchObject({ relationship: "following", followsYou: true });

        const requested = await t.request.get(`/api/users/${pending.id}`).set(me.auth);
        expect(requested.body.data).toMatchObject({ relationship: "requested", followsYou: false });

        const self = await t.request.get(`/api/users/${me.id}`).set(me.auth);
        expect(self.body.data.relationship).toBe("self");
    });

    it("keeps the connections of a private account hidden from strangers only", async () => {
        const target = await createUser({ isPrivate: true });
        const follower = await createUser();
        const stranger = await createUser();
        await seedFollow(follower, target);

        const asStranger = await t.request.get(`/api/users/${target.id}`).set(stranger.auth);
        const asFollower = await t.request.get(`/api/users/${target.id}`).set(follower.auth);
        const asSelf = await t.request.get(`/api/users/${target.id}`).set(target.auth);
        const anonymous = await t.request.get(`/api/users/${target.id}`);

        expect(asStranger.status).toBe(200);
        expect(asStranger.body.data.isPrivate).toBe(true);
        expect(asStranger.body.data.canViewConnections).toBe(false);
        expect(anonymous.body.data.canViewConnections).toBe(false);
        expect(asFollower.body.data.canViewConnections).toBe(true);
        expect(asSelf.body.data.canViewConnections).toBe(true);
    });

    it("finds a profile by username, ignoring case", async () => {
        const target = await createUser({ userName: "find.me" });

        const res = await t.request.get("/api/users/username/FIND.ME");

        expect(res.status).toBe(200);
        expect(res.body.data._id).toBe(target.id);
    });

    it("answers 404 for unknown, unverified and deleted users and 400 for a bad id", async () => {
        const unverified = await createUser({ isVerified: false, userName: "not.verified" });
        const deleted = await createUser({ isDeleted: true, userName: "was.deleted" });

        expectError(await t.request.get(`/api/users/${"a".repeat(24)}`), 404, "USER_NOT_FOUND");
        expectError(await t.request.get(`/api/users/${unverified.id}`), 404, "USER_NOT_FOUND");
        expectError(await t.request.get(`/api/users/${deleted.id}`), 404, "USER_NOT_FOUND");
        expectError(await t.request.get("/api/users/username/not.verified"), 404, "USER_NOT_FOUND");
        expectError(await t.request.get("/api/users/username/was.deleted"), 404, "USER_NOT_FOUND");
        expectError(await t.request.get("/api/users/not-an-id"), 400, "VALIDATION_ERROR");
    });
});
