import { describe, expect, it, vi } from "vitest";
import { Provider } from "../../src/modules/auth/enum/enum.js";
import { FollowStatus } from "../../src/modules/user/enum/enum.js";
import { expectError, useTestApp } from "../helpers/app.js";
import { repositories, searchPlan } from "../helpers/internals.js";
import { createSession, createUser, seedFollow, TEST_PASSWORD, type TestUser } from "../helpers/users.js";

const t = useTestApp();
const { User, Session, Follow, Post, Comment, Otp } = t.db.models;
const repos = repositories(t.container);

const follow = (who: TestUser, target: { id: string }) => t.request.post(`/api/users/${target.id}/follow`).set(who.auth);
const unfollow = (who: TestUser, target: { id: string }) => t.request.delete(`/api/users/${target.id}/follow`).set(who.auth);
const login = (email: string, password: string) => t.request.post("/api/auth/login").send({ email, password });

const failOnSecondCounterWrite = (): void => {
    const original = repos.users.incrementCounters.bind(repos.users);
    vi.spyOn(repos.users, "incrementCounters")
        .mockImplementationOnce(original)
        .mockRejectedValueOnce(new Error("database is down"));
};

describe("M1: Google login on an unverified local account", () => {
    it("drops the password, switches to Google, verifies the account and revokes every old session", async () => {
        const squatter = await createUser({ email: "victim@example.test", isVerified: false });
        const extra = await createSession(squatter);
        expect(await Session.countDocuments({ user: squatter.id })).toBe(2);
        expect((await t.db.user(squatter.id))?.password).toBeTruthy();

        t.fakes.google.register("victim-token", { email: "victim@example.test", sub: "google-victim" });
        const res = await t.request.post("/api/auth/google").send({ idToken: "victim-token" });

        expect(res.status).toBe(200);
        expect(res.body.data.isNewUser).toBe(false);

        const stored = await t.db.user(squatter.id);
        expect(stored?.password).toBeUndefined();
        expect(stored?.provider).toBe(Provider.GOOGLE);
        expect(stored?.isVerified).toBe(true);
        expect(stored?.googleId).toBe("google-victim");

        const sessions = await Session.find({ user: squatter.id }).lean();
        expect(sessions).toHaveLength(1);
        const remaining = sessions.map((session) => String(session._id));
        expect(remaining).not.toContain(squatter.sessionId);
        expect(remaining).not.toContain(extra.sessionId);

        expectError(await login("victim@example.test", TEST_PASSWORD), 400, "GOOGLE_ACCOUNT");
        expectError(await t.request.get("/api/users/me").set(squatter.auth), 401, "SESSION_REVOKED");
        expectError(await t.request.get("/api/users/me").set(extra.auth), 401, "SESSION_REVOKED");
        expect(await User.countDocuments({ email: "victim@example.test" })).toBe(1);
    });
});

describe("M4: floored counters", () => {
    it("repository decrements at 0 stay at 0", async () => {
        const user = await createUser();
        const post = await Post.create({ userId: user.id, content: "post" });

        await repos.users.incrementCounters(user.id, { followersCount: -3, followingCount: -1 });
        await repos.users.incrementFollowingForMany([user.id as never], -2);
        await repos.posts.incrementComments(post._id, -5);

        expect(await t.db.counters(user.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect((await Post.findById(post._id).lean())?.commentsCount).toBe(0);
    });

    it("still adds and subtracts normally, and handles several counters in one update", async () => {
        const user = await createUser({ followersCount: 4, followingCount: 1 });

        await repos.users.incrementCounters(user.id, { followersCount: -1, followingCount: 2 });
        expect(await t.db.counters(user.id)).toEqual({ followersCount: 3, followingCount: 3 });

        await repos.users.incrementCounters(user.id, { followersCount: -10 });
        expect(await t.db.counters(user.id)).toEqual({ followersCount: 0, followingCount: 3 });
    });

    it("unfollowing with counters already at 0 keeps both at 0", async () => {
        const me = await createUser();
        const target = await createUser();
        await Follow.create({ follower: me.id, following: target.id, status: FollowStatus.ACCEPTED, acceptedAt: new Date() });

        const res = await unfollow(me, target);

        expect(res.status).toBe(200);
        expect(await Follow.countDocuments({})).toBe(0);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect(await t.db.counters(target.id)).toEqual({ followersCount: 0, followingCount: 0 });
    });

    it("removing a follower with counters already at 0 keeps both at 0", async () => {
        const me = await createUser();
        const follower = await createUser();
        await Follow.create({ follower: follower.id, following: me.id, status: FollowStatus.ACCEPTED, acceptedAt: new Date() });

        const res = await t.request.delete(`/api/users/me/followers/${follower.id}`).set(me.auth);

        expect(res.status).toBe(200);
        expect(await Follow.countDocuments({})).toBe(0);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect(await t.db.counters(follower.id)).toEqual({ followersCount: 0, followingCount: 0 });
    });

    it("deleting a comment when the post count is already 0 keeps it at 0", async () => {
        const owner = await createUser();
        const post = await Post.create({ userId: owner.id, content: "post" });
        const created = await t.request.post(`/api/posts/${post._id}/comments`).set(owner.auth).send({ content: "hi" });
        expect(created.status).toBe(201);
        await Post.updateOne({ _id: post._id }, { $set: { commentsCount: 0 } });

        const res = await t.request.delete(`/api/comments/${created.body.data._id}`).set(owner.auth);

        expect(res.status).toBe(200);
        expect((await Post.findById(post._id).lean())?.commentsCount).toBe(0);
        expect((await Comment.findById(created.body.data._id).lean())?.isDeleted).toBe(true);
    });
});

describe("M5: follow writes and counters change together", () => {
    it("follow: a failure after the follow document write leaves nothing behind", async () => {
        const me = await createUser();
        const target = await createUser();
        failOnSecondCounterWrite();

        const res = await follow(me, target);

        expectError(res, 500, "INTERNAL_ERROR");
        expect(await Follow.countDocuments({})).toBe(0);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect(await t.db.counters(target.id)).toEqual({ followersCount: 0, followingCount: 0 });

        vi.restoreAllMocks();
        expect((await follow(me, target)).status).toBe(201);
        expect(await t.db.counters(target.id)).toEqual({ followersCount: 1, followingCount: 0 });
    });

    it("unfollow: a failure keeps the follow document and the counters", async () => {
        const me = await createUser();
        const target = await createUser();
        await seedFollow(me, target);
        failOnSecondCounterWrite();

        expectError(await unfollow(me, target), 500, "INTERNAL_ERROR");

        expect((await t.db.follow(me.id, target.id))?.status).toBe(FollowStatus.ACCEPTED);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 1 });
        expect(await t.db.counters(target.id)).toEqual({ followersCount: 1, followingCount: 0 });
    });

    it("removeFollower: a failure keeps the follow document and the counters", async () => {
        const me = await createUser();
        const follower = await createUser();
        await seedFollow(follower, me);
        failOnSecondCounterWrite();

        expectError(await t.request.delete(`/api/users/me/followers/${follower.id}`).set(me.auth), 500, "INTERNAL_ERROR");

        expect((await t.db.follow(follower.id, me.id))?.status).toBe(FollowStatus.ACCEPTED);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 1, followingCount: 0 });
        expect(await t.db.counters(follower.id)).toEqual({ followersCount: 0, followingCount: 1 });
    });

    it("acceptRequest: a failure keeps the request pending and the counters", async () => {
        const me = await createUser({ isPrivate: true });
        const requester = await createUser();
        await seedFollow(requester, me, { status: FollowStatus.PENDING });
        failOnSecondCounterWrite();

        const res = await t.request.post(`/api/users/me/follow-requests/${requester.id}/accept`).set(me.auth);

        expectError(res, 500, "INTERNAL_ERROR");
        const stored = await t.db.follow(requester.id, me.id);
        expect(stored?.status).toBe(FollowStatus.PENDING);
        expect(stored?.acceptedAt).toBeUndefined();
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect(await t.db.counters(requester.id)).toEqual({ followersCount: 0, followingCount: 0 });
    });

    it("a duplicate follow still answers 409 and adds nothing", async () => {
        const me = await createUser();
        const target = await createUser();
        await follow(me, target);

        expectError(await follow(me, target), 409, "ALREADY_FOLLOWING");

        expect(await Follow.countDocuments({})).toBe(1);
        expect(await t.db.counters(target.id)).toEqual({ followersCount: 1, followingCount: 0 });
    });
});

describe("M6: acceptAllPending", () => {
    const consistent = async (users: TestUser[]): Promise<void> => {
        for (const user of users) {
            const followers = await Follow.countDocuments({ following: user.id, status: FollowStatus.ACCEPTED });
            const following = await Follow.countDocuments({ follower: user.id, status: FollowStatus.ACCEPTED });
            expect(await t.db.counters(user.id)).toEqual({ followersCount: followers, followingCount: following });
        }
    };

    it("counters equal the real follow documents while requesters unfollow at the same moment", async () => {
        for (let round = 0; round < 3; round += 1) {
            await t.db.clear();
            const me = await createUser({ isPrivate: true });
            const requesters = await Promise.all(Array.from({ length: 10 }, () => createUser()));
            for (const requester of requesters) await seedFollow(requester, me, { status: FollowStatus.PENDING });

            const responses = await Promise.all([
                t.request.patch("/api/users/me/settings").set(me.auth).send({ isPrivate: false }),
                ...requesters.slice(0, 6).map((requester) => unfollow(requester, me)),
            ]);

            expect(responses[0]?.status).toBe(200);
            for (const res of responses.slice(1)) expect(res.status).toBe(200);
            expect(await Follow.countDocuments({ status: FollowStatus.PENDING })).toBe(0);
            await consistent([me, ...requesters]);
            expect(await Follow.countDocuments({ following: me.id })).toBe(4);
        }
    });

    it("accepts every pending request and reports the modified count", async () => {
        const me = await createUser({ isPrivate: true });
        const requesters = await Promise.all(Array.from({ length: 3 }, () => createUser()));
        for (const requester of requesters) await seedFollow(requester, me, { status: FollowStatus.PENDING });

        const res = await t.request.patch("/api/users/me/settings").set(me.auth).send({ isPrivate: false });

        expect(res.body.data.acceptedFollowRequests).toBe(3);
        expect(await Follow.countDocuments({ following: me.id, status: FollowStatus.ACCEPTED })).toBe(3);
        await consistent([me, ...requesters]);
    });
});

describe("M7: user search uses the userName index", () => {
    it("the query plan is an index scan on userName", async () => {
        await createUser({ userName: "alice1" });
        await createUser({ userName: "bob" });

        const plan = await searchPlan("ali");

        expect(plan).toContain("IXSCAN");
        expect(plan).toContain("userName_1");
        expect(plan).not.toContain("COLLSCAN");
    });

    it("returns the same results for lower and upper case queries", async () => {
        await createUser({ userName: "alice1", followersCount: 5 });
        await createUser({ userName: "alice2", followersCount: 10 });
        await createUser({ userName: "alicia" });
        await createUser({ userName: "bob" });
        await createUser({ userName: "malice" });

        const lower = await t.request.get("/api/users/search").query({ q: "ali" });
        const upper = await t.request.get("/api/users/search").query({ q: "ALI" });

        for (const res of [lower, upper]) {
            expect(res.status).toBe(200);
            expect(res.body.data.map((user: { userName: string }) => user.userName)).toEqual([
                "alice2",
                "alice1",
                "alicia",
            ]);
            expect(res.body.pagination.total).toBe(3);
        }
    });
});

describe("comment create and delete are transactional", () => {
    it("create: a failure on the post counter leaves no comment and the same count", async () => {
        const owner = await createUser();
        const post = await Post.create({ userId: owner.id, content: "post" });
        vi.spyOn(repos.posts, "incrementComments").mockRejectedValueOnce(new Error("database is down"));

        const res = await t.request.post(`/api/posts/${post._id}/comments`).set(owner.auth).send({ content: "hi" });

        expectError(res, 500, "INTERNAL_ERROR");
        expect(await Comment.countDocuments({})).toBe(0);
        expect((await Post.findById(post._id).lean())?.commentsCount).toBe(0);
    });

    it("delete: a failure on the post counter keeps the comment and the same count", async () => {
        const owner = await createUser();
        const post = await Post.create({ userId: owner.id, content: "post" });
        const created = await t.request.post(`/api/posts/${post._id}/comments`).set(owner.auth).send({ content: "hi" });
        expect((await Post.findById(post._id).lean())?.commentsCount).toBe(1);
        vi.spyOn(repos.posts, "incrementComments").mockRejectedValueOnce(new Error("database is down"));

        const res = await t.request.delete(`/api/comments/${created.body.data._id}`).set(owner.auth);

        expectError(res, 500, "INTERNAL_ERROR");
        const stored = await Comment.findById(created.body.data._id).lean();
        expect(stored?.isDeleted).toBe(false);
        expect(stored?.deletedAt).toBeUndefined();
        expect((await Post.findById(post._id).lean())?.commentsCount).toBe(1);
    });

    it("create and delete move the counter together on success", async () => {
        const owner = await createUser();
        const post = await Post.create({ userId: owner.id, content: "post" });

        const created = await t.request.post(`/api/posts/${post._id}/comments`).set(owner.auth).send({ content: "hi" });
        expect((await Post.findById(post._id).lean())?.commentsCount).toBe(1);

        await t.request.delete(`/api/comments/${created.body.data._id}`).set(owner.auth);
        expect((await Post.findById(post._id).lean())?.commentsCount).toBe(0);
        expect((await Comment.findById(created.body.data._id).lean())?.isDeleted).toBe(true);
    });
});

describe("email endpoints never reveal whether an account exists", () => {
    const identical = (responses: { status: number; body: unknown }[]): void => {
        const [first, ...rest] = responses;
        for (const res of rest) {
            expect(res.status).toBe(first?.status);
            expect(res.body).toEqual(first?.body);
        }
    };

    it("forgot-password: existing account, unknown email and OTP cooldown answer identically", async () => {
        const user = await createUser();
        const send = (email: string) => t.request.post("/api/auth/forgot-password").send({ email });

        const existing = await send(user.email);
        await vi.waitFor(() => expect(t.fakes.mail.to(user.email)).toHaveLength(1));
        const otpBefore = await Otp.findOne({ email: user.email }).lean();

        const cooldown = await send(user.email);
        const unknown = await send("ghost@example.test");

        expect(existing.status).toBe(200);
        identical([existing, cooldown, unknown]);
        expect(otpBefore?.purpose).toBe("reset-password");
    });

    it("forgot-password: the cooldown skips the email silently and leaves the OTP untouched", async () => {
        const user = await createUser();

        await t.request.post("/api/auth/forgot-password").send({ email: user.email });
        await vi.waitFor(() => expect(t.fakes.mail.to(user.email)).toHaveLength(1));
        const before = await Otp.findOne({ email: user.email }).lean();

        const second = await t.request.post("/api/auth/forgot-password").send({ email: user.email });
        await new Promise((resolve) => setTimeout(resolve, 150));

        expect(second.status).toBe(200);
        expect(t.fakes.mail.to(user.email)).toHaveLength(1);
        const after = await Otp.findOne({ email: user.email }).lean();
        expect(after?.codeHash).toBe(before?.codeHash);
        expect(await Otp.countDocuments({ email: user.email })).toBe(1);
    });

    it("resend-verification: unverified, verified, unknown and cooldown answer identically", async () => {
        const unverified = await createUser({ isVerified: false });
        const verified = await createUser();
        const send = (email: string) => t.request.post("/api/auth/resend-verification").send({ email });

        const first = await send(unverified.email);
        await vi.waitFor(() => expect(t.fakes.mail.to(unverified.email)).toHaveLength(1));
        const cooldown = await send(unverified.email);
        const alreadyVerified = await send(verified.email);
        const unknown = await send("ghost@example.test");
        await new Promise((resolve) => setTimeout(resolve, 150));

        expect(first.status).toBe(200);
        identical([first, cooldown, alreadyVerified, unknown]);
        expect(t.fakes.mail.to(unverified.email)).toHaveLength(1);
        expect(t.fakes.mail.to(verified.email)).toHaveLength(0);
        expect(t.fakes.mail.to("ghost@example.test")).toHaveLength(0);
        expect(await Otp.countDocuments({})).toBe(1);
    });

    it("a mail failure does not change the answer", async () => {
        const user = await createUser();
        t.fakes.mail.failNext(1);

        const res = await t.request.post("/api/auth/forgot-password").send({ email: user.email });
        const unknown = await t.request.post("/api/auth/forgot-password").send({ email: "ghost@example.test" });
        await new Promise((resolve) => setTimeout(resolve, 150));

        identical([res, unknown]);
        expect(t.fakes.mail.to(user.email)).toHaveLength(0);
        expect(await Otp.countDocuments({ email: user.email })).toBe(0);
    });
});
