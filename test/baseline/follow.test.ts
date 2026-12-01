import { describe, expect, it } from "vitest";
import { FollowStatus } from "../../src/modules/user/enum/enum.js";
import { expectError, useTestApp } from "../helpers/app.js";
import { createUser, seedFollow, type TestUser } from "../helpers/users.js";

const t = useTestApp();
const { Follow } = t.db.models;

const follow = (who: TestUser, target: { id: string }) => t.request.post(`/api/users/${target.id}/follow`).set(who.auth);
const unfollow = (who: TestUser, target: { id: string }) => t.request.delete(`/api/users/${target.id}/follow`).set(who.auth);

const expectCounters = async (user: TestUser, followersCount: number, followingCount: number): Promise<void> => {
    expect(await t.db.counters(user.id)).toEqual({ followersCount, followingCount });
};

describe("follow: public accounts", () => {
    it("follows right away and updates both counters", async () => {
        const me = await createUser();
        const target = await createUser();

        const res = await follow(me, target);

        expect(res.status).toBe(201);
        expect(res.body.data).toEqual({ relationship: "following" });
        const stored = await t.db.follow(me.id, target.id);
        expect(stored?.status).toBe(FollowStatus.ACCEPTED);
        expect(stored?.acceptedAt).toBeInstanceOf(Date);
        await expectCounters(target, 1, 0);
        await expectCounters(me, 0, 1);

        const profile = await t.request.get(`/api/users/${target.id}`).set(me.auth);
        expect(profile.body.data.relationship).toBe("following");
        expect(profile.body.data.followersCount).toBe(1);
    });

    it("answers 409 for a duplicate follow and does not count it twice", async () => {
        const me = await createUser();
        const target = await createUser();
        await follow(me, target);

        const res = await follow(me, target);

        expectError(res, 409, "ALREADY_FOLLOWING");
        expect(await Follow.countDocuments({ follower: me.id, following: target.id })).toBe(1);
        await expectCounters(target, 1, 0);
        await expectCounters(me, 0, 1);
    });

    it("rejects invalid targets and changes nothing", async () => {
        const me = await createUser();
        const unverified = await createUser({ isVerified: false });
        const deleted = await createUser({ isDeleted: true });

        expectError(await follow(me, me), 400, "CANNOT_FOLLOW_SELF");
        expectError(await follow(me, { id: "a".repeat(24) }), 404, "USER_NOT_FOUND");
        expectError(await follow(me, unverified), 404, "USER_NOT_FOUND");
        expectError(await follow(me, deleted), 404, "USER_NOT_FOUND");
        expectError(await follow(me, { id: "nope" }), 400, "VALIDATION_ERROR");
        expectError(await t.request.post(`/api/users/${unverified.id}/follow`), 401, "NO_TOKEN");

        expect(await Follow.countDocuments({})).toBe(0);
        await expectCounters(me, 0, 0);
    });

    it("unfollows, restores both counters and allows following again", async () => {
        const me = await createUser();
        const target = await createUser();
        await follow(me, target);

        const res = await unfollow(me, target);

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({ relationship: "none" });
        expect(await Follow.countDocuments({})).toBe(0);
        await expectCounters(target, 0, 0);
        await expectCounters(me, 0, 0);

        expect((await follow(me, target)).status).toBe(201);
        await expectCounters(target, 1, 0);
        await expectCounters(me, 0, 1);
    });

    it("answers 404 when unfollowing someone I don't follow", async () => {
        const me = await createUser();
        const target = await createUser();

        expectError(await unfollow(me, target), 404, "NOT_FOLLOWING");
        await expectCounters(target, 0, 0);
        await expectCounters(me, 0, 0);
    });

    it("removes a follower and fixes both counters", async () => {
        const me = await createUser();
        const follower = await createUser();
        await follow(follower, me);
        await expectCounters(me, 1, 0);

        const res = await t.request.delete(`/api/users/me/followers/${follower.id}`).set(me.auth);

        expect(res.status).toBe(200);
        expect(await Follow.countDocuments({})).toBe(0);
        await expectCounters(me, 0, 0);
        await expectCounters(follower, 0, 0);
    });

    it("answers 404 when removing someone who doesn't follow me, even if their request is pending", async () => {
        const me = await createUser({ isPrivate: true });
        const stranger = await createUser();
        const requester = await createUser();
        await follow(requester, me);

        expectError(await t.request.delete(`/api/users/me/followers/${stranger.id}`).set(me.auth), 404, "NOT_A_FOLLOWER");
        expectError(await t.request.delete(`/api/users/me/followers/${requester.id}`).set(me.auth), 404, "NOT_A_FOLLOWER");

        expect((await t.db.follow(requester.id, me.id))?.status).toBe(FollowStatus.PENDING);
        await expectCounters(me, 0, 0);
    });
});

describe("follow: private accounts and requests", () => {
    it("follow becomes a pending request: 202, no counters yet", async () => {
        const me = await createUser();
        const target = await createUser({ isPrivate: true });

        const res = await follow(me, target);

        expect(res.status).toBe(202);
        expect(res.body.data).toEqual({ relationship: "requested" });
        const stored = await t.db.follow(me.id, target.id);
        expect(stored?.status).toBe(FollowStatus.PENDING);
        expect(stored?.acceptedAt).toBeUndefined();
        await expectCounters(target, 0, 0);
        await expectCounters(me, 0, 0);

        const duplicate = await follow(me, target);
        expectError(duplicate, 409, "ALREADY_REQUESTED");
        expect(await Follow.countDocuments({})).toBe(1);
    });

    it("lists the request for the target and for the requester", async () => {
        const me = await createUser();
        const target = await createUser({ isPrivate: true });
        await follow(me, target);

        const incoming = await t.request.get("/api/users/me/follow-requests").set(target.auth);
        const outgoing = await t.request.get("/api/users/me/follow-requests/sent").set(me.auth);
        const profile = await t.request.get("/api/users/me").set(target.auth);

        expect(incoming.status).toBe(200);
        expect(incoming.body.data).toHaveLength(1);
        expect(incoming.body.data[0].user._id).toBe(me.id);
        expect(incoming.body.data[0].since).toEqual(expect.any(String));
        expect(incoming.body.pagination).toMatchObject({ page: 1, limit: 20, total: 1, totalPages: 1, hasNextPage: false });
        expect(outgoing.body.data.map((item: { user: { _id: string } }) => item.user._id)).toEqual([target.id]);
        expect(profile.body.data.pendingFollowRequests).toBe(1);

        expectError(await t.request.get("/api/users/me/follow-requests"), 401, "NO_TOKEN");
    });

    it("accepting a request turns it into a follow and updates the counters once", async () => {
        const requester = await createUser();
        const me = await createUser({ isPrivate: true });
        await follow(requester, me);

        const res = await t.request.post(`/api/users/me/follow-requests/${requester.id}/accept`).set(me.auth);

        expect(res.status).toBe(200);
        const stored = await t.db.follow(requester.id, me.id);
        expect(stored?.status).toBe(FollowStatus.ACCEPTED);
        expect(stored?.acceptedAt).toBeInstanceOf(Date);
        await expectCounters(me, 1, 0);
        await expectCounters(requester, 0, 1);

        const again = await t.request.post(`/api/users/me/follow-requests/${requester.id}/accept`).set(me.auth);
        expectError(again, 404, "FOLLOW_REQUEST_NOT_FOUND");
        await expectCounters(me, 1, 0);
        await expectCounters(requester, 0, 1);
    });

    it("only the target can accept a request", async () => {
        const requester = await createUser();
        const target = await createUser({ isPrivate: true });
        const bystander = await createUser();
        await follow(requester, target);

        const byRequester = await t.request.post(`/api/users/me/follow-requests/${target.id}/accept`).set(requester.auth);
        const byBystander = await t.request.post(`/api/users/me/follow-requests/${requester.id}/accept`).set(bystander.auth);

        expectError(byRequester, 404, "FOLLOW_REQUEST_NOT_FOUND");
        expectError(byBystander, 404, "FOLLOW_REQUEST_NOT_FOUND");
        expect((await t.db.follow(requester.id, target.id))?.status).toBe(FollowStatus.PENDING);
        await expectCounters(target, 0, 0);
    });

    it("declining deletes the request and leaves the counters alone", async () => {
        const requester = await createUser();
        const me = await createUser({ isPrivate: true });
        await follow(requester, me);

        const res = await t.request.delete(`/api/users/me/follow-requests/${requester.id}`).set(me.auth);

        expect(res.status).toBe(200);
        expect(await Follow.countDocuments({})).toBe(0);
        await expectCounters(me, 0, 0);
        await expectCounters(requester, 0, 0);
        expectError(
            await t.request.delete(`/api/users/me/follow-requests/${requester.id}`).set(me.auth),
            404,
            "FOLLOW_REQUEST_NOT_FOUND"
        );
    });

    it("declining can't remove an already accepted follower", async () => {
        const follower = await createUser();
        const me = await createUser();
        await follow(follower, me);

        const res = await t.request.delete(`/api/users/me/follow-requests/${follower.id}`).set(me.auth);

        expectError(res, 404, "FOLLOW_REQUEST_NOT_FOUND");
        expect((await t.db.follow(follower.id, me.id))?.status).toBe(FollowStatus.ACCEPTED);
        await expectCounters(me, 1, 0);
    });

    it("the requester can cancel their own pending request", async () => {
        const me = await createUser();
        const target = await createUser({ isPrivate: true });
        await follow(me, target);

        const res = await unfollow(me, target);

        expect(res.status).toBe(200);
        expect(res.body.message).toBe("Follow request cancelled");
        expect(res.body.data).toEqual({ relationship: "none" });
        expect(await Follow.countDocuments({})).toBe(0);
        await expectCounters(target, 0, 0);
        await expectCounters(me, 0, 0);
    });

    it("paginates the request lists", async () => {
        const me = await createUser({ isPrivate: true });
        for (let n = 0; n < 3; n += 1) await follow(await createUser(), me);

        const first = await t.request.get("/api/users/me/follow-requests?limit=2&page=1").set(me.auth);
        const second = await t.request.get("/api/users/me/follow-requests?limit=2&page=2").set(me.auth);

        expect(first.body.data).toHaveLength(2);
        expect(first.body.pagination).toMatchObject({ total: 3, totalPages: 2, hasNextPage: true });
        expect(second.body.data).toHaveLength(1);
        expect(second.body.pagination.hasNextPage).toBe(false);
    });
});

describe("follow: followers and following lists", () => {
    it("lists followers and following newest first with my relationship to each", async () => {
        const target = await createUser({ userName: "target.user" });
        const old = await createUser({ userName: "follower.old" });
        const mid = await createUser({ userName: "follower.mid" });
        const recent = await createUser({ userName: "follower.new" });
        const viewer = await createUser();
        await seedFollow(old, target, { createdAt: new Date("2024-01-01") });
        await seedFollow(mid, target, { createdAt: new Date("2024-02-01") });
        await seedFollow(recent, target, { createdAt: new Date("2024-03-01") });
        await seedFollow(viewer, mid);
        await seedFollow(target, old);

        const followers = await t.request.get(`/api/users/${target.id}/followers`).set(viewer.auth);
        const following = await t.request.get(`/api/users/${target.id}/following`);

        expect(followers.status).toBe(200);
        expect(followers.body.data.map((item: { user: { userName: string } }) => item.user.userName)).toEqual([
            "follower.new",
            "follower.mid",
            "follower.old",
        ]);
        expect(followers.body.data[1].user.relationship).toBe("following");
        expect(followers.body.data[0].user.relationship).toBe("none");
        expect(followers.body.data[0].since).toEqual(expect.any(String));
        expect(followers.body.pagination).toMatchObject({ page: 1, limit: 20, total: 3, totalPages: 1, hasNextPage: false });
        expect(following.status).toBe(200);
        expect(following.body.data.map((item: { user: { _id: string } }) => item.user._id)).toEqual([old.id]);
        expect(following.body.data[0].user.relationship).toBe("none");
    });

    it("lists my own followers and following through /me", async () => {
        const me = await createUser();
        const fan = await createUser();
        const idol = await createUser();
        await seedFollow(fan, me);
        await seedFollow(me, idol);

        const followers = await t.request.get("/api/users/me/followers").set(me.auth);
        const following = await t.request.get("/api/users/me/following").set(me.auth);

        expect(followers.body.data.map((item: { user: { _id: string } }) => item.user._id)).toEqual([fan.id]);
        expect(following.body.data.map((item: { user: { _id: string } }) => item.user._id)).toEqual([idol.id]);
        expectError(await t.request.get("/api/users/me/followers"), 401, "NO_TOKEN");
    });

    it("paginates and validates the page parameters", async () => {
        const target = await createUser();
        for (let n = 0; n < 3; n += 1) await seedFollow(await createUser(), target);

        const page = await t.request.get(`/api/users/${target.id}/followers?limit=2&page=2`);

        expect(page.body.data).toHaveLength(1);
        expect(page.body.pagination).toMatchObject({ page: 2, limit: 2, total: 3, totalPages: 2, hasNextPage: false });
        expectError(await t.request.get(`/api/users/${target.id}/followers?page=0`), 400, "VALIDATION_ERROR");
        expectError(await t.request.get(`/api/users/${target.id}/followers?limit=51`), 400, "VALIDATION_ERROR");
    });

    it("answers 404 for a missing, unverified or deleted user", async () => {
        const unverified = await createUser({ isVerified: false });
        const deleted = await createUser({ isDeleted: true });

        expectError(await t.request.get(`/api/users/${"a".repeat(24)}/followers`), 404, "USER_NOT_FOUND");
        expectError(await t.request.get(`/api/users/${unverified.id}/following`), 404, "USER_NOT_FOUND");
        expectError(await t.request.get(`/api/users/${deleted.id}/followers`), 404, "USER_NOT_FOUND");
    });

    it("hides a private account's followers and following from everyone but the owner and accepted followers", async () => {
        const target = await createUser({ isPrivate: true });
        const follower = await createUser();
        const pending = await createUser();
        const stranger = await createUser();
        await seedFollow(follower, target);
        await seedFollow(pending, target, { status: FollowStatus.PENDING });

        for (const path of ["followers", "following"]) {
            const url = `/api/users/${target.id}/${path}`;
            expectError(await t.request.get(url).set(stranger.auth), 403, "PRIVATE_ACCOUNT");
            expectError(await t.request.get(url).set(pending.auth), 403, "PRIVATE_ACCOUNT");
            expectError(await t.request.get(url), 403, "PRIVATE_ACCOUNT");
            expect((await t.request.get(url).set(follower.auth)).status).toBe(200);
            expect((await t.request.get(url).set(target.auth)).status).toBe(200);
        }

        const list = await t.request.get(`/api/users/${target.id}/followers`).set(follower.auth);
        expect(list.body.data.map((item: { user: { _id: string } }) => item.user._id)).toEqual([follower.id]);
    });

    it("a stranger who requests access still can't see the lists until the request is accepted", async () => {
        const target = await createUser({ isPrivate: true });
        const requester = await createUser();
        await follow(requester, target);
        expectError(await t.request.get(`/api/users/${target.id}/followers`).set(requester.auth), 403, "PRIVATE_ACCOUNT");

        await t.request.post(`/api/users/me/follow-requests/${requester.id}/accept`).set(target.auth);
        expect((await t.request.get(`/api/users/${target.id}/followers`).set(requester.auth)).status).toBe(200);

        await unfollow(requester, target);
        expectError(await t.request.get(`/api/users/${target.id}/followers`).set(requester.auth), 403, "PRIVATE_ACCOUNT");
    });
});
