import { Types } from "mongoose";
import { describe, expect, it, vi } from "vitest";
import { NotificationTargetType, NotificationType } from "../../src/modules/notification/enum/enum.js";
import { PostVisibility } from "../../src/modules/post/enum/enum.js";
import { FollowStatus } from "../../src/modules/user/enum/enum.js";
import { expectError, settle, useTestApp } from "../helpers/app.js";
import { repositories, searchQueryPlan } from "../helpers/internals.js";
import {
    createUser,
    seedBlock,
    seedFollow,
    seedFriendRequest,
    seedFriends,
    type TestUser,
} from "../helpers/users.js";

const t = useTestApp();
const { Block, Follow, FriendList, FriendRequest, Notification, Post, Comment } = t.db.models;

const block = (who: TestUser, target: TestUser) => t.request.post(`/api/blocks/${target.id}`).set(who.auth);
const unblock = (who: TestUser, target: TestUser) => t.request.delete(`/api/blocks/${target.id}`).set(who.auth);
const blockList = (who: TestUser, query = "") => t.request.get(`/api/blocks${query}`).set(who.auth);

const follow = (who: TestUser, target: TestUser) => t.request.post(`/api/users/${target.id}/follow`).set(who.auth);
const profile = (who: TestUser | null, target: TestUser) => {
    const request = t.request.get(`/api/users/${target.id}`);
    return who ? request.set(who.auth) : request;
};
const profileByName = (who: TestUser, target: TestUser) =>
    t.request.get(`/api/users/username/${target.userName}`).set(who.auth);
const sendFriend = (who: TestUser, target: TestUser) => t.request.post(`/api/friends/requests/${target.id}`).set(who.auth);
const acceptFriend = (who: TestUser, sender: TestUser) =>
    t.request.post(`/api/friends/requests/${sender.id}/accept`).set(who.auth);
const friendship = async (who: TestUser, other: TestUser): Promise<string> =>
    (await t.request.get(`/api/users/${other.id}/friendship`).set(who.auth)).body["data"].status;

const seedPost = (owner: TestUser, visibility = PostVisibility.PUBLIC) =>
    Post.create({ userId: owner.id, content: "a post", visibility });
const comment = (who: TestUser, postId: string, content = "a comment") =>
    t.request.post(`/api/posts/${postId}/comments`).set(who.auth).send({ content });
const reply = (who: TestUser, commentId: string, content = "a reply") =>
    t.request.post(`/api/comments/${commentId}/replies`).set(who.auth).send({ content });
const commentsCount = async (postId: string): Promise<number> => (await Post.findById(postId).lean())?.commentsCount ?? -1;

const friendsOf = async (user: TestUser): Promise<string[]> =>
    ((await FriendList.findOne({ userId: user.id }).lean())?.friends ?? []).map(String);
const followsBetween = (first: TestUser, second: TestUser) =>
    Follow.countDocuments({
        $or: [
            { follower: first.id, following: second.id },
            { follower: second.id, following: first.id },
        ],
    });
const notificationsBetween = (first: TestUser, second: TestUser) =>
    Notification.countDocuments({
        $or: [
            { recipientId: first.id, senderId: second.id },
            { recipientId: second.id, senderId: first.id },
        ],
    });
const ids = (rows: { user: { _id: string } }[]): string[] => rows.map((row) => row.user._id);

const pair = async (options: { isPrivate?: boolean } = {}) => [await createUser(), await createUser(options)] as const;

describe("blocks: endpoints", () => {
    it("POST blocks: 201 with the user id and blockedAt, and stores one Block", async () => {
        const [me, other] = await pair();

        const res = await block(me, other);

        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ success: true, data: { userId: other.id, blockedAt: expect.any(String) } });
        const stored = await Block.find({}).lean();
        expect(stored).toHaveLength(1);
        expect(String(stored[0]?.blockerId)).toBe(me.id);
        expect(String(stored[0]?.blockedId)).toBe(other.id);
    });

    it("rejects yourself, unknown, unverified and deleted users, bad ids and anonymous callers", async () => {
        const me = await createUser();
        const unverified = await createUser({ isVerified: false });
        const deleted = await createUser({ isDeleted: true });

        expectError(await block(me, me), 400, "CANNOT_BLOCK_SELF");
        expectError(await t.request.post(`/api/blocks/${new Types.ObjectId()}`).set(me.auth), 404, "USER_NOT_FOUND");
        expectError(await block(me, unverified), 404, "USER_NOT_FOUND");
        expectError(await block(me, deleted), 404, "USER_NOT_FOUND");
        expectError(await t.request.post("/api/blocks/nope").set(me.auth), 400, "VALIDATION_ERROR");
        expectError(await t.request.post(`/api/blocks/${unverified.id}`), 401, "NO_TOKEN");
        expectError(await t.request.get("/api/blocks"), 401, "NO_TOKEN");
        expect(await Block.countDocuments({})).toBe(0);
    });

    it("blocking twice is 409 ALREADY_BLOCKED and keeps one document", async () => {
        const [me, other] = await pair();
        await block(me, other);

        expectError(await block(me, other), 409, "ALREADY_BLOCKED");

        expect(await Block.countDocuments({})).toBe(1);
    });

    it("either user can block the other even when already blocked by them", async () => {
        const [me, other] = await pair();

        expect((await block(other, me)).status).toBe(201);
        expect((await block(me, other)).status).toBe(201);

        expect(await Block.countDocuments({})).toBe(2);
    });

    it("DELETE removes only my block; not blocked is 404 NOT_BLOCKED", async () => {
        const [me, other] = await pair();
        await block(me, other);
        await block(other, me);

        const res = await unblock(me, other);

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, message: "User unblocked" });
        expect(await Block.countDocuments({ blockerId: me.id })).toBe(0);
        expect(await Block.countDocuments({ blockerId: other.id })).toBe(1);
        expectError(await profile(me, other), 404, "USER_NOT_FOUND");
        expectError(await profile(other, me), 403, "YOU_BLOCKED_USER");
        expect(await friendship(me, other)).toBe("blocked");
        expectError(await unblock(me, other), 404, "NOT_BLOCKED");
        expectError(await unblock(me, me), 400, "CANNOT_BLOCK_SELF");
    });

    it("re-blocking after an unblock works", async () => {
        const [me, other] = await pair();
        await block(me, other);
        await unblock(me, other);

        expect((await block(me, other)).status).toBe(201);

        expect(await Block.countDocuments({ blockerId: me.id, blockedId: other.id })).toBe(1);
        expectError(await profile(me, other), 403, "YOU_BLOCKED_USER");
    });

    it("the block list is mine only, newest first, page-based, with PublicUser and blockedAt", async () => {
        const me = await createUser();
        const [first, second, third] = [await createUser(), await createUser(), await createUser()];
        const blocksMe = await createUser();
        for (const user of [first, second, third]) expect((await block(me, user)).status).toBe(201);
        await block(blocksMe, me);

        const page1 = await blockList(me, "?page=1&limit=2");
        const page2 = await blockList(me, "?page=2&limit=2");

        expect(page1.status).toBe(200);
        expect(ids(page1.body.data)).toEqual([third.id, second.id]);
        expect(page1.body.pagination).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2, hasNextPage: true });
        expect(ids(page2.body.data)).toEqual([first.id]);
        expect(page2.body.pagination).toMatchObject({ page: 2, total: 3, hasNextPage: false });
        expect(page1.body.data[0]).toEqual({
            user: expect.objectContaining({ _id: third.id, userName: third.userName }),
            blockedAt: expect.any(String),
        });
        expect(page1.body.data[0].user).not.toHaveProperty("email");
        expect((await blockList(blocksMe)).body.data.map((row: any) => row.user._id)).toEqual([me.id]);
        expectError(await blockList(me, "?limit=0"), 400, "VALIDATION_ERROR");
    });

    it("rate limit: 60 per hour per user, shared by POST and DELETE, not by GET", async () => {
        const [me, other] = await pair();
        for (let attempt = 1; attempt <= 60; attempt += 1) {
            expect((await unblock(me, other)).status).toBe(404);
        }

        expectError(await block(me, other), 429, "RATE_LIMITED");
        expectError(await unblock(me, other), 429, "RATE_LIMITED");
        expect(await Block.countDocuments({})).toBe(0);
        expect((await blockList(me)).status).toBe(200);
        expect((await block(other, me)).status).toBe(201);
    });
});

describe("blocks: the block transaction", () => {
    it("following both ways: both follows are gone and all four counters drop by one", async () => {
        const [me, other] = await pair();
        const fan = await createUser();
        expect((await follow(me, other)).status).toBe(201);
        expect((await follow(other, me)).status).toBe(201);
        expect((await follow(fan, me)).status).toBe(201);

        expect((await block(me, other)).status).toBe(201);

        expect(await followsBetween(me, other)).toBe(0);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 1, followingCount: 0 });
        expect(await t.db.counters(other.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect(await t.db.follow(fan.id, me.id)).not.toBeNull();
    });

    it("as friends: each is pulled from the other's list, other friends stay, no counter changes", async () => {
        const [me, other] = await pair();
        const third = await createUser();
        for (const [sender, receiver] of [[me, other], [me, third]] as const) {
            expect((await sendFriend(sender, receiver)).status).toBe(201);
            expect((await acceptFriend(receiver, sender)).status).toBe(200);
        }

        expect((await block(other, me)).status).toBe(201);

        expect(await friendsOf(me)).toEqual([third.id]);
        expect(await friendsOf(other)).toEqual([]);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect(await friendship(me, other)).toBe("blocked");
        expect(await friendship(other, me)).toBe("blocked");
    });

    it("pending follow and friend requests are removed without touching counters", async () => {
        const me = await createUser({ followersCount: 3, followingCount: 2 });
        const other = await createUser({ isPrivate: true, followersCount: 5, followingCount: 4 });
        expect((await follow(me, other)).status).toBe(202);
        expect((await sendFriend(other, me)).status).toBe(201);

        expect((await block(me, other)).status).toBe(201);

        expect(await followsBetween(me, other)).toBe(0);
        expect(await FriendRequest.countDocuments({})).toBe(0);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 3, followingCount: 2 });
        expect(await t.db.counters(other.id)).toEqual({ followersCount: 5, followingCount: 4 });
    });

    it("an accepted follow one way and a pending request the other way: only the accepted one moves counters", async () => {
        const me = await createUser({ isPrivate: true });
        const other = await createUser();
        expect((await follow(me, other)).status).toBe(201);
        expect((await follow(other, me)).status).toBe(202);

        expect((await block(other, me)).status).toBe(201);

        expect(await followsBetween(me, other)).toBe(0);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect(await t.db.counters(other.id)).toEqual({ followersCount: 0, followingCount: 0 });
    });

    it("removes every notification between the two, in both directions, and keeps the others", async () => {
        const [me, other] = await pair();
        const third = await createUser();
        await follow(me, other);
        await follow(other, me);
        await sendFriend(other, me);
        const post = await seedPost(me);
        await comment(other, String(post._id));
        await follow(third, me);
        await vi.waitFor(async () => expect(await notificationsBetween(me, other)).toBe(4));
        await vi.waitFor(async () => expect(await Notification.countDocuments({ senderId: third.id })).toBe(1));

        expect((await block(me, other)).status).toBe(201);

        await vi.waitFor(async () => expect(await notificationsBetween(me, other)).toBe(0));
        expect(await Notification.countDocuments({ senderId: third.id })).toBe(1);
    });
});

describe("blocks: races with the real endpoints", () => {
    const ROUNDS = 24;
    const after = <T>(ms: number, run: () => PromiseLike<T>): Promise<T> =>
        new Promise((resolve, reject) => setTimeout(() => Promise.resolve(run()).then(resolve, reject), ms));
    const offset = (round: number): number => round % 8;

    const acceptedCounts = async (user: TestUser) => ({
        followersCount: await Follow.countDocuments({ following: user.id, status: FollowStatus.ACCEPTED }),
        followingCount: await Follow.countDocuments({ follower: user.id, status: FollowStatus.ACCEPTED }),
    });

    const expectSevered = async (me: TestUser, other: TestUser): Promise<void> => {
        expect(await followsBetween(me, other)).toBe(0);
        expect(await FriendRequest.countDocuments({ pairKey: [me.id, other.id].sort().join(":") })).toBe(0);
        expect(await friendsOf(me)).not.toContain(other.id);
        expect(await friendsOf(other)).not.toContain(me.id);
        for (const user of [me, other]) expect(await t.db.counters(user.id)).toEqual(await acceptedCounts(user));
    };

    const racingPair = async (round: number) => {
        const [me, other] = await pair({ isPrivate: round % 3 === 0 });
        const fan = await createUser();
        await seedFollow(fan, me);
        await seedFollow(other, fan);
        return { me, other };
    };

    it("block versus follow at the same moment never leaves a follow, and counters match", async () => {
        for (let round = 0; round < ROUNDS; round += 1) {
            const { me, other } = await racingPair(round);
            const blocker = round % 2 === 0 ? other : me;
            const target = blocker === other ? me : other;

            const [followed, blocked] = await Promise.all([
                after(offset(round), () => follow(me, other)),
                block(blocker, target),
            ]);

            expect(blocked.status).toBe(201);
            expect([201, 202, 403, 404]).toContain(followed.status);
            await expectSevered(me, other);
            expect(await t.db.counters(me.id)).toEqual({ followersCount: 1, followingCount: 0 });
            expect(await t.db.counters(other.id)).toEqual({ followersCount: 0, followingCount: 1 });
            await vi.waitFor(async () => expect(await notificationsBetween(me, other)).toBe(0));
        }
        await settle(200);
        expect(await Notification.countDocuments({})).toBe(0);
    });

    it("block versus friend request at the same moment never leaves a request or its notification", async () => {
        for (let round = 0; round < ROUNDS; round += 1) {
            const { me, other } = await racingPair(round);
            const blocker = round % 2 === 0 ? other : me;
            const target = blocker === other ? me : other;

            const [sent, blocked] = await Promise.all([
                after(offset(round), () => sendFriend(me, other)),
                block(blocker, target),
            ]);

            expect(blocked.status).toBe(201);
            expect([201, 403, 404]).toContain(sent.status);
            await expectSevered(me, other);
            await vi.waitFor(async () => expect(await notificationsBetween(me, other)).toBe(0));
        }
        await settle(200);
        expect(await Notification.countDocuments({})).toBe(0);
    });

    it("block versus accepting a friend request leaves no friendship", async () => {
        for (let round = 0; round < ROUNDS; round += 1) {
            const [me, other] = await pair();
            expect((await sendFriend(me, other)).status).toBe(201);

            const [accepted, blocked] = await Promise.all([
                after(offset(round), () => acceptFriend(other, me)),
                block(me, other),
            ]);

            expect(blocked.status).toBe(201);
            expect([200, 403, 404]).toContain(accepted.status);
            expect(await friendsOf(me)).toEqual([]);
            expect(await friendsOf(other)).toEqual([]);
            expect(await FriendRequest.countDocuments({ senderId: me.id })).toBe(0);
        }
    });
});

describe("blocks: each race guard, with the interleaving forced", () => {
    const repos = repositories(t.container);

    it("a follow undoes itself, counters included, when a block commits between its commit and its re-check", async () => {
        const [me, other] = await pair();
        const create = repos.follows.create.bind(repos.follows);
        const spy = vi.spyOn(repos.follows, "create").mockImplementationOnce(async (data, session) => {
            const created = await create(data, session);
            await seedBlock(other, me);
            return created;
        });

        expectError(await follow(me, other), 404, "USER_NOT_FOUND");

        spy.mockRestore();
        expect(await followsBetween(me, other)).toBe(0);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect(await t.db.counters(other.id)).toEqual({ followersCount: 0, followingCount: 0 });
        await settle(150);
        expect(await Notification.countDocuments({})).toBe(0);
    });

    it("a friend request deletes itself when a block commits right after its insert", async () => {
        const [me, other] = await pair();
        const insert = repos.friendRequests.insert.bind(repos.friendRequests);
        const spy = vi.spyOn(repos.friendRequests, "insert").mockImplementationOnce(async (sender, receiver, session) => {
            const created = await insert(sender, receiver, session);
            await seedBlock(me, other);
            return created;
        });

        expectError(await sendFriend(me, other), 403, "YOU_BLOCKED_USER");

        spy.mockRestore();
        expect(await FriendRequest.countDocuments({})).toBe(0);
        await settle(150);
        expect(await Notification.countDocuments({})).toBe(0);
    });

    it("the block's second pass removes a follow and a friend request committed inside its transaction", async () => {
        const [me, other] = await pair();
        const insert = repos.blocks.insert.bind(repos.blocks);
        const spy = vi.spyOn(repos.blocks, "insert").mockImplementationOnce(async (blocker, blocked, session) => {
            const created = await insert(blocker, blocked, session);
            await seedFollow(other, me);
            await seedFriendRequest(other, me);
            return created;
        });

        expect((await block(me, other)).status).toBe(201);

        spy.mockRestore();
        expect(await followsBetween(me, other)).toBe(0);
        expect(await FriendRequest.countDocuments({})).toBe(0);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect(await t.db.counters(other.id)).toEqual({ followersCount: 0, followingCount: 0 });
    });
});

describe("blocks: notification guard", () => {
    it("a notification stored just as a block commits is deleted and never pushed", async () => {
        const [me, other] = await pair();
        const repos = repositories(t.container);
        await t.request.post("/api/users/me/devices").set(other.auth).send({ token: "fcm-device-token-other-0001" });
        const upsert = repos.notifications.upsertUnique.bind(repos.notifications);
        const spy = vi.spyOn(repos.notifications, "upsertUnique").mockImplementationOnce(async (key, fields) => {
            const stored = await upsert(key, fields);
            await seedBlock(other, me);
            return stored;
        });

        expect((await follow(me, other)).status).toBe(201);

        await vi.waitFor(() => expect(spy).toHaveBeenCalled());
        await settle(150);
        spy.mockRestore();
        expect(await Notification.countDocuments({})).toBe(0);
        expect(t.fakes.push.sent).toHaveLength(0);
    });
});

describe("blocks: profiles", () => {
    it("they blocked me gives 404, I blocked them gives 403, by id and by username", async () => {
        const [me, other] = await pair();
        expect((await block(other, me)).status).toBe(201);

        expectError(await profile(me, other), 404, "USER_NOT_FOUND");
        expectError(await profileByName(me, other), 404, "USER_NOT_FOUND");
        expectError(await profile(other, me), 403, "YOU_BLOCKED_USER");
        expectError(await profileByName(other, me), 403, "YOU_BLOCKED_USER");
    });

    it("anonymous viewers, third users and the user themselves are unaffected", async () => {
        const [me, other] = await pair();
        const third = await createUser();
        await block(me, other);

        expect((await profile(null, other)).status).toBe(200);
        expect((await profile(third, other)).status).toBe(200);
        expect((await profile(other, other)).body.data.friendship).toBe("none");
    });

    it("the friendship field never shows blocked on a profile the viewer can still see", async () => {
        const [me, other] = await pair();
        await block(me, other);

        expectError(await profile(me, other), 403, "YOU_BLOCKED_USER");
        expectError(await profile(other, me), 404, "USER_NOT_FOUND");
        expect(await friendship(me, other)).toBe("blocked");
        await unblock(me, other);
        expect((await profile(me, other)).body.data).toMatchObject({ friendship: "none", relationship: "none" });
    });
});

describe("blocks: follows", () => {
    it("following someone who blocked me is 404, someone I blocked is 403; nothing is created", async () => {
        const [me, other] = await pair();
        const privateOne = await createUser({ isPrivate: true });
        await block(other, me);
        await block(me, privateOne);

        expectError(await follow(me, other), 404, "USER_NOT_FOUND");
        expectError(await follow(other, me), 403, "YOU_BLOCKED_USER");
        expectError(await follow(me, privateOne), 403, "YOU_BLOCKED_USER");
        expectError(await follow(privateOne, me), 404, "USER_NOT_FOUND");

        expect(await Follow.countDocuments({})).toBe(0);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 0 });
        await settle(150);
        expect(await Notification.countDocuments({})).toBe(0);
    });

    it("accepting a follow request from a user in a block relation is 404 and changes nothing", async () => {
        const owner = await createUser({ isPrivate: true });
        const [blockedByOwner, blockedOwner] = [await createUser(), await createUser()];
        await seedFollow(blockedByOwner, owner, { status: FollowStatus.PENDING });
        await seedFollow(blockedOwner, owner, { status: FollowStatus.PENDING });
        await seedBlock(owner, blockedByOwner);
        await seedBlock(blockedOwner, owner);

        for (const requester of [blockedByOwner, blockedOwner]) {
            expectError(
                await t.request.post(`/api/users/me/follow-requests/${requester.id}/accept`).set(owner.auth),
                404,
                "FOLLOW_REQUEST_NOT_FOUND"
            );
            expect((await t.db.follow(requester.id, owner.id))?.status).toBe(FollowStatus.PENDING);
        }
        expect(await t.db.counters(owner.id)).toEqual({ followersCount: 0, followingCount: 0 });
    });

    it("incoming and outgoing follow-request lists filter users in a block relation", async () => {
        const me = await createUser({ isPrivate: true });
        const [blockedByMe, blockedMe, friendly] = [await createUser(), await createUser(), await createUser()];
        const [privateBlocked, privateFriendly] = [
            await createUser({ isPrivate: true }),
            await createUser({ isPrivate: true }),
        ];
        for (const requester of [blockedByMe, blockedMe, friendly]) {
            await seedFollow(requester, me, { status: FollowStatus.PENDING });
        }
        await seedFollow(me, privateBlocked, { status: FollowStatus.PENDING });
        await seedFollow(me, privateFriendly, { status: FollowStatus.PENDING });
        await seedBlock(me, blockedByMe);
        await seedBlock(blockedMe, me);
        await seedBlock(privateBlocked, me);

        const incoming = await t.request.get("/api/users/me/follow-requests").set(me.auth);
        const outgoing = await t.request.get("/api/users/me/follow-requests/sent").set(me.auth);

        expect(ids(incoming.body.data)).toEqual([friendly.id]);
        expect(incoming.body.pagination.total).toBe(1);
        expect(ids(outgoing.body.data)).toEqual([privateFriendly.id]);
        expect(outgoing.body.pagination.total).toBe(1);
    });

    it("followers and following lists of another user: they blocked me is 404, I blocked them is 403", async () => {
        const [me, other] = await pair();
        await block(me, other);

        for (const path of ["followers", "following"]) {
            expectError(await t.request.get(`/api/users/${other.id}/${path}`).set(me.auth), 403, "YOU_BLOCKED_USER");
            expectError(await t.request.get(`/api/users/${me.id}/${path}`).set(other.auth), 404, "USER_NOT_FOUND");
            expect((await t.request.get(`/api/users/${other.id}/${path}`)).status).toBe(200);
            expect((await t.request.get(`/api/users/me/${path}`).set(me.auth)).status).toBe(200);
        }
    });

    it("followers and following lists: when both blocked each other, the 404 wins", async () => {
        const [me, other] = await pair();
        await block(me, other);
        await block(other, me);

        for (const path of ["followers", "following"]) {
            expectError(await t.request.get(`/api/users/${other.id}/${path}`).set(me.auth), 404, "USER_NOT_FOUND");
            expectError(await t.request.get(`/api/users/${me.id}/${path}`).set(other.auth), 404, "USER_NOT_FOUND");
        }
    });

    it("followers and following lists filter rows for users in a block relation with the viewer", async () => {
        const [me, other] = await pair();
        const [hub, plain] = [await createUser(), await createUser()];
        for (const user of [me, other, plain]) await seedFollow(user, hub);
        for (const user of [me, other, plain]) await seedFollow(hub, user);
        await block(other, me);

        const followersForMe = await t.request.get(`/api/users/${hub.id}/followers`).set(me.auth);
        const followingForOther = await t.request.get(`/api/users/${hub.id}/following`).set(other.auth);
        const anonymous = await t.request.get(`/api/users/${hub.id}/followers`);

        expect(ids(followersForMe.body.data).sort()).toEqual([me.id, plain.id].sort());
        expect(followersForMe.body.pagination.total).toBe(2);
        expect(ids(followingForOther.body.data).sort()).toEqual([other.id, plain.id].sort());
        expect(followingForOther.body.pagination.total).toBe(2);
        expect(anonymous.body.pagination.total).toBe(3);
    });
});

describe("blocks: search and suggestions", () => {
    it("search excludes self and users in a block relation; others still see them", async () => {
        const me = await createUser({ userName: "blkme" });
        const blockedByMe = await createUser({ userName: "blkone" });
        const blockedMe = await createUser({ userName: "blktwo" });
        const visible = await createUser({ userName: "blkthree" });
        await block(me, blockedByMe);
        await block(blockedMe, me);

        const mine = await t.request.get("/api/users/search?q=blk").set(me.auth);
        const theirs = await t.request.get("/api/users/search?q=blk").set(blockedByMe.auth);
        const anonymous = await t.request.get("/api/users/search?q=blk");

        expect(mine.body.data.map((user: any) => user._id)).toEqual([visible.id]);
        expect(mine.body.pagination.total).toBe(1);
        expect(theirs.body.data.map((user: any) => user._id).sort()).toEqual([blockedMe.id, visible.id].sort());
        expect(anonymous.body.pagination.total).toBe(4);
    });

    it("the search query with a non-empty blockedIds list still uses the userName index", async () => {
        const me = await createUser({ userName: "alice0" });
        const blocked = [await createUser({ userName: "alice1" }), await createUser({ userName: "alice2" })];
        for (const user of blocked) await block(me, user);
        await createUser({ userName: "bob" });

        const excludeIds = [me.id, ...blocked.map((user) => user.id)];
        const plan = await searchQueryPlan(t.container, "ali", excludeIds);

        expect(excludeIds).toHaveLength(3);
        expect(plan).toContain("IXSCAN");
        expect(plan).toContain('"indexName":"userName_1"');
        expect(plan).not.toContain("COLLSCAN");
    });

    it("suggestions exclude blocked users in both the friends-of-friends and the popular stage", async () => {
        const me = await createUser();
        const middle = await createUser();
        const [fofBlocked, fofBlocksMe, fofVisible] = [await createUser(), await createUser(), await createUser()];
        const popularBlocked = await createUser({ followersCount: 900 });
        const popularBlocksMe = await createUser({ followersCount: 800 });
        const popularVisible = await createUser({ followersCount: 700 });
        await seedFollow(me, middle);
        for (const user of [fofBlocked, fofBlocksMe, fofVisible]) await seedFollow(middle, user);
        await block(me, fofBlocked);
        await block(fofBlocksMe, me);
        await block(me, popularBlocked);
        await block(popularBlocksMe, me);

        const res = await t.request.get("/api/users/suggestions?limit=30").set(me.auth);

        const suggested: string[] = res.body.data.map((item: any) => item.user._id);
        expect(res.status).toBe(200);
        expect(res.body.data[0]).toMatchObject({ user: { _id: fofVisible.id }, reason: "followed_by_people_you_follow" });
        expect(suggested).toContain(popularVisible.id);
        for (const hidden of [fofBlocked, fofBlocksMe, popularBlocked, popularBlocksMe]) {
            expect(suggested).not.toContain(hidden.id);
        }
    });
});

describe("blocks: posts", () => {
    it("a public post is 404 POST_NOT_FOUND in both directions; the owner, third users and anonymous still see it", async () => {
        const [owner, viewer] = await pair();
        const third = await createUser();
        const post = await seedPost(owner);
        const read = (who: TestUser | null) => {
            const request = t.request.get(`/api/posts/${post.id}`);
            return who ? request.set(who.auth) : request;
        };

        await block(viewer, owner);
        expectError(await read(viewer), 404, "POST_NOT_FOUND");
        await unblock(viewer, owner);
        await block(owner, viewer);
        expectError(await read(viewer), 404, "POST_NOT_FOUND");

        expect((await read(owner)).status).toBe(200);
        expect((await read(third)).status).toBe(200);
        expect((await read(null)).status).toBe(200);
    });

    it("a blocked follower gets 404 POST_NOT_FOUND on a followers-only post, not 403", async () => {
        const [owner, follower] = await pair();
        await seedFollow(follower, owner);
        const post = await seedPost(owner, PostVisibility.FOLLOWERS);
        await seedBlock(owner, follower);

        expectError(await t.request.get(`/api/posts/${post.id}`).set(follower.auth), 404, "POST_NOT_FOUND");
        expectError(await t.request.get(`/api/posts/${post.id}/comments`).set(follower.auth), 404, "POST_NOT_FOUND");
    });
});

describe("blocks: comments and replies", () => {
    const setup = async () => {
        const owner = await createUser();
        const [me, blocked, plain] = [await createUser(), await createUser(), await createUser()];
        const post = await seedPost(owner);
        const postId = String(post._id);
        return { owner, me, blocked, plain, postId };
    };

    it("commenting on a post of a user in a block relation is 404 POST_NOT_FOUND in both directions", async () => {
        const { owner, me, blocked, postId } = await setup();
        await block(owner, me);
        await block(blocked, owner);

        expectError(await comment(me, postId), 404, "POST_NOT_FOUND");
        expectError(await comment(blocked, postId), 404, "POST_NOT_FOUND");

        expect(await Comment.countDocuments({})).toBe(0);
        expect(await commentsCount(postId)).toBe(0);
    });

    it("replying when blocked with the parent author or the replied-to author is 404 COMMENT_NOT_FOUND", async () => {
        const { me, blocked, plain, postId } = await setup();
        const byBlocked = await comment(blocked, postId, "parent by blocked");
        const byPlain = await comment(plain, postId, "parent by plain");
        const replyByBlocked = await reply(blocked, byPlain.body.data._id, "reply by blocked");
        expect(replyByBlocked.status).toBe(201);
        await block(me, blocked);
        const before = await commentsCount(postId);

        expectError(await reply(me, byBlocked.body.data._id), 404, "COMMENT_NOT_FOUND");
        expectError(await reply(me, replyByBlocked.body.data._id), 404, "COMMENT_NOT_FOUND");
        expectError(await reply(blocked, (await comment(me, postId, "mine")).body.data._id), 404, "COMMENT_NOT_FOUND");

        expect((await reply(me, byPlain.body.data._id)).status).toBe(201);
        expect(await commentsCount(postId)).toBe(before + 2);
        expect(await Comment.countDocuments({ parentId: byBlocked.body.data._id })).toBe(0);
    });

    it("the comment list, the replies list and getById hide authors in a block relation with the viewer", async () => {
        const { me, blocked, plain, postId } = await setup();
        const top = await comment(plain, postId, "top");
        const fromBlocked = await comment(blocked, postId, "from blocked");
        const replyFromBlocked = await reply(blocked, top.body.data._id, "blocked reply");
        const replyToBlocked = await reply(plain, replyFromBlocked.body.data._id, "answer to blocked");
        const mine = await comment(me, postId, "mine");
        await block(blocked, me);

        const list = await t.request.get(`/api/posts/${postId}/comments`).set(me.auth);
        const replies = await t.request.get(`/api/comments/${top.body.data._id}/replies`).set(me.auth);
        const anonymousList = await t.request.get(`/api/posts/${postId}/comments`);

        expect(list.body.data.map((item: any) => item._id).sort()).toEqual([top.body.data._id, mine.body.data._id].sort());
        expect(list.body.pagination.total).toBe(2);
        expect(replies.body.data.map((item: any) => item._id)).toEqual([replyToBlocked.body.data._id]);
        expect(replies.body.data[0].replyTo).toBeNull();
        expect(replies.body.pagination.total).toBe(1);
        expect(anonymousList.body.pagination.total).toBe(3);
        expectError(await t.request.get(`/api/comments/${fromBlocked.body.data._id}`).set(me.auth), 404, "COMMENT_NOT_FOUND");
        expectError(await t.request.get(`/api/comments/${fromBlocked.body.data._id}/replies`).set(me.auth), 404, "COMMENT_NOT_FOUND");
        expect((await t.request.get(`/api/comments/${fromBlocked.body.data._id}`)).status).toBe(200);

        const blockedView = await t.request.get(`/api/posts/${postId}/comments`).set(blocked.auth);
        expect(blockedView.body.data.map((item: any) => item._id)).not.toContain(mine.body.data._id);
    });

    it("not blocked: the post owner can still delete a blocked user's old comment", async () => {
        const { owner, me, postId } = await setup();
        const old = await comment(me, postId, "old comment");
        await block(owner, me);

        const res = await t.request.delete(`/api/comments/${old.body.data._id}`).set(owner.auth);

        expect(res.status).toBe(200);
        expect((await Comment.findById(old.body.data._id).lean())?.isDeleted).toBe(true);
        expect(await commentsCount(postId)).toBe(0);
    });

    it("not blocked: a user can still delete their own comment on a blocked user's post", async () => {
        const { owner, me, postId } = await setup();
        const mine = await comment(me, postId, "mine");
        await block(me, owner);

        const res = await t.request.delete(`/api/comments/${mine.body.data._id}`).set(me.auth);

        expect(res.status).toBe(200);
        expect((await Comment.findById(mine.body.data._id).lean())?.isDeleted).toBe(true);
        expect(await commentsCount(postId)).toBe(0);
    });
});

describe("blocks: notifications", () => {
    it("blocking removes existing ones and later actions create none", async () => {
        const [me, other] = await pair();
        await Notification.create({
            recipientId: me.id,
            senderId: other.id,
            type: NotificationType.FOLLOW,
            targetType: NotificationTargetType.USER,
            targetId: other.id,
        });
        await Notification.create({
            recipientId: other.id,
            senderId: me.id,
            type: NotificationType.FRIEND_ACCEPTED,
            targetType: NotificationTargetType.USER,
            targetId: me.id,
        });

        await block(other, me);

        await vi.waitFor(async () => expect(await notificationsBetween(me, other)).toBe(0));
        expect((await t.request.get("/api/notifications/unread-count").set(me.auth)).body.data).toEqual({ count: 0 });
        await follow(me, other);
        await sendFriend(me, other);
        await settle(150);
        expect(await notificationsBetween(me, other)).toBe(0);
    });
});

describe("blocks: friends", () => {
    it("status `blocked` is reachable through the real endpoint, and the mutual count respects blocks", async () => {
        const [me, other] = await pair();
        const shared = await createUser();
        await seedFriends(me, shared);
        await seedFriends(other, shared);
        expect((await t.request.get(`/api/users/${other.id}/mutual-friends`).set(me.auth)).body.data).toEqual({ count: 1 });

        await block(other, me);

        expect(await friendship(me, other)).toBe("blocked");
        expect(await friendship(other, me)).toBe("blocked");
        expectError(await t.request.get(`/api/users/${other.id}/mutual-friends`).set(me.auth), 404, "USER_NOT_FOUND");
        expectError(await t.request.get(`/api/users/${me.id}/mutual-friends`).set(other.auth), 403, "YOU_BLOCKED_USER");
        expectError(await sendFriend(me, other), 404, "USER_NOT_FOUND");
        expectError(await sendFriend(other, me), 403, "YOU_BLOCKED_USER");
    });
});

describe("blocks: unblock", () => {
    it("does not bring back pending follow and friend requests", async () => {
        const me = await createUser();
        const other = await createUser({ isPrivate: true });
        expect((await follow(me, other)).status).toBe(202);
        expect((await sendFriend(other, me)).status).toBe(201);
        await block(other, me);

        expect((await unblock(other, me)).status).toBe(200);

        expect(await followsBetween(me, other)).toBe(0);
        expect(await FriendRequest.countDocuments({})).toBe(0);
        expect((await profile(me, other)).body.data).toMatchObject({ relationship: "none", friendship: "none" });
        expect(ids((await t.request.get("/api/users/me/follow-requests").set(other.auth)).body.data)).toEqual([]);
        expect((await t.request.get("/api/friends/requests/incoming").set(me.auth)).body.data).toEqual([]);
    });

    it("restores visibility but no relationships", async () => {
        const [me, other] = await pair();
        await follow(me, other);
        await follow(other, me);
        await sendFriend(me, other);
        await acceptFriend(other, me);
        const post = await seedPost(other);
        await block(me, other);

        expect((await unblock(me, other)).status).toBe(200);

        expect((await profile(me, other)).body.data).toMatchObject({ relationship: "none", friendship: "none" });
        expect((await profile(other, me)).status).toBe(200);
        expect((await t.request.get(`/api/posts/${post.id}`).set(me.auth)).status).toBe(200);
        expect(await followsBetween(me, other)).toBe(0);
        expect(await friendsOf(me)).toEqual([]);
        expect(await friendsOf(other)).toEqual([]);
        expect(await t.db.counters(me.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect(await t.db.counters(other.id)).toEqual({ followersCount: 0, followingCount: 0 });

        expect((await follow(me, other)).status).toBe(201);
        expect((await sendFriend(other, me)).status).toBe(201);
    });
});
