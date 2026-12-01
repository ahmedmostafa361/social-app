import { Types } from "mongoose";
import { describe, expect, it, vi } from "vitest";
import { PostVisibility } from "../../src/modules/post/enum/enum.js";
import { NotificationType } from "../../src/modules/notification/enum/enum.js";
import { FollowStatus } from "../../src/modules/user/enum/enum.js";
import { expectError, settle, useTestApp, type ApiResponse } from "../helpers/app.js";
import { searchQueryPlan } from "../helpers/internals.js";
import {
    createUser,
    seedBlock,
    seedFollow,
    seedFriendIds,
    seedFriendRequest,
    seedFriends,
    type TestUser,
} from "../helpers/users.js";

const t = useTestApp();
const { Post, Notification, FriendRequest, FriendList } = t.db.models;

const send = (who: TestUser, target: TestUser) => t.request.post(`/api/friends/requests/${target.id}`).set(who.auth);
const accept = (who: TestUser, sender: TestUser) =>
    t.request.post(`/api/friends/requests/${sender.id}/accept`).set(who.auth);
const decline = (who: TestUser, sender: TestUser) =>
    t.request.post(`/api/friends/requests/${sender.id}/decline`).set(who.auth);
const cancel = (who: TestUser, receiver: TestUser) =>
    t.request.delete(`/api/friends/requests/${receiver.id}`).set(who.auth);
const unfriend = (who: TestUser, friend: TestUser) => t.request.delete(`/api/friends/${friend.id}`).set(who.auth);
const status = (who: TestUser, target: TestUser) => t.request.get(`/api/users/${target.id}/friendship`).set(who.auth);

const friendsOf = async (user: TestUser): Promise<string[]> =>
    ((await FriendList.findOne({ userId: user.id }).lean())?.friends ?? []).map(String);

const pendingBetween = (first: TestUser, second: TestUser) =>
    FriendRequest.countDocuments({ pairKey: [first.id, second.id].sort().join(":") });

const notificationsOf = (user: TestUser, type?: NotificationType) =>
    Notification.find({ recipientId: user.id, ...(type ? { type } : {}) }).lean();

const registerDevice = async (user: TestUser, token: string): Promise<void> => {
    expect((await t.request.post("/api/users/me/devices").set(user.auth).send({ token })).status).toBe(200);
};

const befriend = async (first: TestUser, second: TestUser): Promise<void> => {
    expect((await send(first, second)).status).toBe(201);
    expect((await accept(second, first)).status).toBe(200);
};

const pair = async (options: { isPrivate?: boolean } = {}) => [await createUser(options), await createUser()] as const;

describe("friends: sending requests", () => {
    it("creates the pending request, one FRIEND_REQUEST notification and a push", async () => {
        const [alice, bob] = await pair();
        await registerDevice(bob, "fcm-device-token-bob-000001");

        const res = await send(alice, bob);

        expect(res.status).toBe(201);
        expect(res.body.data).toEqual({ status: "request_sent" });
        const request = await FriendRequest.findOne({ senderId: alice.id, receiverId: bob.id }).lean();
        expect(request?.pairKey).toBe([alice.id, bob.id].sort().join(":"));
        expect(await friendsOf(alice)).toEqual([]);

        await vi.waitFor(async () => expect(await notificationsOf(bob, NotificationType.FRIEND_REQUEST)).toHaveLength(1));
        const [notification] = await notificationsOf(bob, NotificationType.FRIEND_REQUEST);
        expect(String(notification?.senderId)).toBe(alice.id);
        expect(notification?.targetType).toBe("USER");
        expect(String(notification?.targetId)).toBe(alice.id);
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        expect(t.fakes.push.sent[0]?.message.data).toMatchObject({ type: "FRIEND_REQUEST", targetId: alice.id });
    });

    it("friends are an audience only: no follow documents are created", async () => {
        const [alice, bob] = await pair();

        await befriend(alice, bob);

        expect(await t.db.models.Follow.countDocuments({})).toBe(0);
        expect(await t.db.counters(alice.id)).toEqual({ followersCount: 0, followingCount: 0 });
        expect(await t.db.counters(bob.id)).toEqual({ followersCount: 0, followingCount: 0 });
    });

    it("a duplicate send is 409 FRIEND_REQUEST_EXISTS and keeps one request and one notification", async () => {
        const [alice, bob] = await pair();
        await send(alice, bob);
        await vi.waitFor(async () => expect(await notificationsOf(bob)).toHaveLength(1));

        expectError(await send(alice, bob), 409, "FRIEND_REQUEST_EXISTS");

        await settle();
        expect(await pendingBetween(alice, bob)).toBe(1);
        expect(await notificationsOf(bob, NotificationType.FRIEND_REQUEST)).toHaveLength(1);
    });

    it("rejects yourself, unknown, unverified and deleted users", async () => {
        const alice = await createUser();
        const unverified = await createUser({ isVerified: false });
        const deleted = await createUser({ isDeleted: true });

        expectError(await send(alice, alice), 400, "CANNOT_FRIEND_SELF");
        expectError(
            await t.request.post(`/api/friends/requests/${new Types.ObjectId()}`).set(alice.auth),
            404,
            "USER_NOT_FOUND"
        );
        expectError(await send(alice, unverified), 404, "USER_NOT_FOUND");
        expectError(await send(alice, deleted), 404, "USER_NOT_FOUND");
        expect(await FriendRequest.countDocuments({})).toBe(0);
    });

    it("requires authentication", async () => {
        const [, bob] = await pair();

        expectError(await t.request.post(`/api/friends/requests/${bob.id}`), 401, "NO_TOKEN");
    });

    it("a request to someone already a friend is 409 ALREADY_FRIENDS", async () => {
        const [alice, bob] = await pair();
        await befriend(alice, bob);

        expectError(await send(alice, bob), 409, "ALREADY_FRIENDS");
        expectError(await send(bob, alice), 409, "ALREADY_FRIENDS");
        expect(await FriendRequest.countDocuments({})).toBe(0);
    });

    it("sending the reverse request accepts theirs and returns 200 friends", async () => {
        const [alice, bob] = await pair();
        await registerDevice(alice, "fcm-device-token-alice-00001");
        await send(alice, bob);
        await vi.waitFor(async () => expect(await notificationsOf(bob, NotificationType.FRIEND_REQUEST)).toHaveLength(1));

        const res = await send(bob, alice);

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({ status: "friends" });
        expect(await pendingBetween(alice, bob)).toBe(0);
        expect(await friendsOf(alice)).toEqual([bob.id]);
        expect(await friendsOf(bob)).toEqual([alice.id]);
        expect(await notificationsOf(bob, NotificationType.FRIEND_REQUEST)).toHaveLength(0);
        await vi.waitFor(async () => expect(await notificationsOf(alice, NotificationType.FRIEND_ACCEPTED)).toHaveLength(1));
    });

    it("crossed requests at the same moment end with exactly one outcome: friends", async () => {
        for (let round = 0; round < 5; round += 1) {
            const [alice, bob] = await pair();

            const [first, second] = await Promise.all([send(alice, bob), send(bob, alice)]);

            expect([first.status, second.status].sort()).toEqual([200, 201]);
            expect(await friendsOf(alice)).toEqual([bob.id]);
            expect(await friendsOf(bob)).toEqual([alice.id]);
            expect(await pendingBetween(alice, bob)).toBe(0);
            await settle(150);
            expect(await notificationsOf(alice, NotificationType.FRIEND_REQUEST)).toHaveLength(0);
            expect(await notificationsOf(bob, NotificationType.FRIEND_REQUEST)).toHaveLength(0);
        }
    });
});

describe("friends: accept, decline, cancel", () => {
    it("only the receiver can accept: the sender gets 404 and the request stays", async () => {
        const [alice, bob] = await pair();
        await send(alice, bob);

        expectError(await accept(alice, bob), 404, "FRIEND_REQUEST_NOT_FOUND");

        expect(await pendingBetween(alice, bob)).toBe(1);
        expect(await friendsOf(alice)).toEqual([]);
        expect(await friendsOf(bob)).toEqual([]);
    });

    it("accepts: both lists get each other once, the request and its notification go, the sender is notified", async () => {
        const [alice, bob] = await pair();
        await registerDevice(alice, "fcm-device-token-alice-00001");
        await send(alice, bob);
        await vi.waitFor(async () => expect(await notificationsOf(bob, NotificationType.FRIEND_REQUEST)).toHaveLength(1));

        const res = await accept(bob, alice);

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({ status: "friends" });
        expect(await friendsOf(alice)).toEqual([bob.id]);
        expect(await friendsOf(bob)).toEqual([alice.id]);
        expect(await pendingBetween(alice, bob)).toBe(0);
        expect(await notificationsOf(bob, NotificationType.FRIEND_REQUEST)).toHaveLength(0);
        await vi.waitFor(async () => expect(await notificationsOf(alice, NotificationType.FRIEND_ACCEPTED)).toHaveLength(1));
        const [accepted] = await notificationsOf(alice, NotificationType.FRIEND_ACCEPTED);
        expect(String(accepted?.senderId)).toBe(bob.id);
        expect(String(accepted?.targetId)).toBe(bob.id);
        await vi.waitFor(() => expect(t.fakes.push.sent.some((push) => push.message.data?.["type"] === "FRIEND_ACCEPTED")).toBe(true));
    });

    it("a double accept at the same moment gives one 200 and one 404, with no duplicates", async () => {
        const [alice, bob] = await pair();
        await send(alice, bob);

        const results = await Promise.all([accept(bob, alice), accept(bob, alice)]);

        expect(results.map((res) => res.status).sort()).toEqual([200, 404]);
        const loser = results.find((res) => res.status === 404) as ApiResponse;
        expect(loser.body["code"]).toBe("FRIEND_REQUEST_NOT_FOUND");
        expect(await friendsOf(alice)).toEqual([bob.id]);
        expect(await friendsOf(bob)).toEqual([alice.id]);
        await settle(150);
        expect(await notificationsOf(alice, NotificationType.FRIEND_ACCEPTED)).toHaveLength(1);
    });

    it("accepting when there is no request is 404", async () => {
        const [alice, bob] = await pair();

        expectError(await accept(bob, alice), 404, "FRIEND_REQUEST_NOT_FOUND");
        expect(await FriendList.countDocuments({ friends: { $ne: [] } })).toBe(0);
    });

    it("decline deletes the request and its notification and sends nothing", async () => {
        const [alice, bob] = await pair();
        await registerDevice(alice, "fcm-device-token-alice-00001");
        await send(alice, bob);
        await vi.waitFor(async () => expect(await notificationsOf(bob, NotificationType.FRIEND_REQUEST)).toHaveLength(1));
        const before = t.fakes.push.sent.length;

        expectError(await decline(alice, bob), 404, "FRIEND_REQUEST_NOT_FOUND");
        const res = await decline(bob, alice);

        expect(res.status).toBe(200);
        expect(await pendingBetween(alice, bob)).toBe(0);
        expect(await notificationsOf(bob, NotificationType.FRIEND_REQUEST)).toHaveLength(0);
        await settle(150);
        expect(await notificationsOf(alice)).toHaveLength(0);
        expect(t.fakes.push.sent).toHaveLength(before);
        expect(await friendsOf(bob)).toEqual([]);
        expect((await send(alice, bob)).status).toBe(201);
    });

    it("cancel deletes the request and its notification, and only the sender can cancel", async () => {
        const [alice, bob] = await pair();
        await send(alice, bob);
        await vi.waitFor(async () => expect(await notificationsOf(bob, NotificationType.FRIEND_REQUEST)).toHaveLength(1));

        expectError(await cancel(bob, alice), 404, "FRIEND_REQUEST_NOT_FOUND");
        expect(await pendingBetween(alice, bob)).toBe(1);

        const res = await cancel(alice, bob);

        expect(res.status).toBe(200);
        expect(await pendingBetween(alice, bob)).toBe(0);
        expect(await notificationsOf(bob, NotificationType.FRIEND_REQUEST)).toHaveLength(0);
        expectError(await cancel(alice, bob), 404, "FRIEND_REQUEST_NOT_FOUND");
    });
});

describe("friends: unfriend", () => {
    it("removes each from the other's list, from either side", async () => {
        const [alice, bob] = await pair();
        const carol = await createUser();
        await befriend(alice, bob);
        await befriend(alice, carol);

        const res = await unfriend(alice, bob);

        expect(res.status).toBe(200);
        expect(await friendsOf(alice)).toEqual([carol.id]);
        expect(await friendsOf(bob)).toEqual([]);

        expect((await unfriend(carol, alice)).status).toBe(200);
        expect(await friendsOf(alice)).toEqual([]);
        expect(await friendsOf(carol)).toEqual([]);
    });

    it("is 404 NOT_FRIENDS when they are not friends, and for a second unfriend", async () => {
        const [alice, bob] = await pair();
        await befriend(alice, bob);

        expect((await unfriend(alice, bob)).status).toBe(200);

        expectError(await unfriend(alice, bob), 404, "NOT_FRIENDS");
        expectError(await unfriend(bob, alice), 404, "NOT_FRIENDS");
        expectError(await unfriend(alice, await createUser()), 404, "NOT_FRIENDS");
    });

    it("two unfriends at the same moment give one 200 and one 404", async () => {
        const [alice, bob] = await pair();
        await befriend(alice, bob);

        const results = await Promise.all([unfriend(alice, bob), unfriend(bob, alice)]);

        expect(results.map((res) => res.status).sort()).toEqual([200, 404]);
        expect(await friendsOf(alice)).toEqual([]);
        expect(await friendsOf(bob)).toEqual([]);
    });

    it("friends can be re-added after an unfriend", async () => {
        const [alice, bob] = await pair();
        await befriend(alice, bob);
        await unfriend(alice, bob);

        await befriend(bob, alice);

        expect(await friendsOf(alice)).toEqual([bob.id]);
        expect(await friendsOf(bob)).toEqual([alice.id]);
    });
});

describe("friends: the 5000 cap", () => {
    it("rejects a new request when the sender is at 5000", async () => {
        const [alice, bob] = await pair();
        await seedFriendIds(alice, 5000);

        expectError(await send(alice, bob), 409, "FRIEND_LIMIT_REACHED");

        expect(await FriendRequest.countDocuments({})).toBe(0);
    });

    it("rejects a new request when the receiver is at 5000", async () => {
        const [alice, bob] = await pair();
        await seedFriendIds(bob, 5000);

        expectError(await send(alice, bob), 409, "FRIEND_LIMIT_REACHED");

        expect(await FriendRequest.countDocuments({})).toBe(0);
    });

    it("accept is 409 when the accepting side is full: the request is kept and nothing changes", async () => {
        const [alice, bob] = await pair();
        await send(alice, bob);
        await seedFriendIds(bob, 5000);

        expectError(await accept(bob, alice), 409, "FRIEND_LIMIT_REACHED");

        expect(await pendingBetween(alice, bob)).toBe(1);
        expect(await friendsOf(bob)).toHaveLength(5000);
        expect(await friendsOf(alice)).toEqual([]);
    });

    it("accept is 409 when the sender's side is full: the request is kept and the receiver's list is rolled back", async () => {
        const [alice, bob] = await pair();
        await send(alice, bob);
        await seedFriendIds(alice, 5000);

        expectError(await accept(bob, alice), 409, "FRIEND_LIMIT_REACHED");

        expect(await pendingBetween(alice, bob)).toBe(1);
        expect(await friendsOf(alice)).toHaveLength(5000);
        expect(await friendsOf(bob)).toEqual([]);
        await settle(150);
        expect(await notificationsOf(alice, NotificationType.FRIEND_ACCEPTED)).toHaveLength(0);
    });

    it("the reverse send that would auto-accept is 409 at the cap and keeps their request", async () => {
        const [alice, bob] = await pair();
        await send(alice, bob);
        await seedFriendIds(bob, 5000);

        expectError(await send(bob, alice), 409, "FRIEND_LIMIT_REACHED");

        expect(await pendingBetween(alice, bob)).toBe(1);
    });

    it("concurrent accepts at 4999: only one succeeds, the other request is kept", async () => {
        const target = await createUser();
        const first = await createUser();
        const second = await createUser();
        await send(first, target);
        await send(second, target);
        await seedFriendIds(target, 4999);

        const results = await Promise.all([accept(target, first), accept(target, second)]);

        expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
        const loser = results.find((res) => res.status === 409) as ApiResponse;
        expect(loser.body["code"]).toBe("FRIEND_LIMIT_REACHED");
        expect(await friendsOf(target)).toHaveLength(5000);
        const winners = [first, second].filter((_user, index) => results[index]?.status === 200);
        const losers = [first, second].filter((_user, index) => results[index]?.status === 409);
        expect(await friendsOf(winners[0] as TestUser)).toEqual([target.id]);
        expect(await friendsOf(losers[0] as TestUser)).toEqual([]);
        expect(await pendingBetween(winners[0] as TestUser, target)).toBe(0);
        expect(await pendingBetween(losers[0] as TestUser, target)).toBe(1);
    });
});

describe("friends: lists", () => {
    it("lists my friends newest first with page pagination", async () => {
        const me = await createUser();
        const friends: TestUser[] = [];
        for (let index = 0; index < 5; index += 1) {
            const friend = await createUser();
            await befriend(friend, me);
            friends.push(friend);
        }
        const newestFirst = [...friends].reverse().map((friend) => friend.id);

        const first = await t.request.get("/api/friends?page=1&limit=2").set(me.auth);
        const second = await t.request.get("/api/friends?page=2&limit=2").set(me.auth);
        const third = await t.request.get("/api/friends?page=3&limit=2").set(me.auth);
        const beyond = await t.request.get("/api/friends?page=4&limit=2").set(me.auth);

        const ids = (res: ApiResponse): string[] => res.body["data"].map((user: { _id: string }) => user._id);
        expect(ids(first)).toEqual(newestFirst.slice(0, 2));
        expect(ids(second)).toEqual(newestFirst.slice(2, 4));
        expect(ids(third)).toEqual(newestFirst.slice(4));
        expect(ids(beyond)).toEqual([]);
        expect(first.body["pagination"]).toEqual({ page: 1, limit: 2, total: 5, totalPages: 3, hasNextPage: true });
        expect(third.body["pagination"]).toMatchObject({ page: 3, hasNextPage: false });
        expect(first.body["data"][0]).toMatchObject({ userName: expect.any(String), isPrivate: false });
    });

    it("pages through a 5000-friend list without loading it", async () => {
        const me = await createUser();
        await seedFriendIds(me, 4998);
        const last = await createUser();
        const newest = await createUser();
        await befriend(last, me);
        await befriend(newest, me);

        const res = await t.request.get("/api/friends?page=1&limit=2").set(me.auth);

        expect(res.body["data"].map((user: { _id: string }) => user._id)).toEqual([newest.id, last.id]);
        expect(res.body["pagination"]).toMatchObject({ total: 5000, totalPages: 2500 });
    });

    it("an empty list is an empty page", async () => {
        const me = await createUser();

        const res = await t.request.get("/api/friends").set(me.auth);

        expect(res.status).toBe(200);
        expect(res.body["data"]).toEqual([]);
        expect(res.body["pagination"]).toMatchObject({ total: 0, totalPages: 0, hasNextPage: false });
    });

    it("incoming and outgoing requests list the other user and when the request was made", async () => {
        const me = await createUser();
        const senders = [await createUser(), await createUser(), await createUser()];
        const target = await createUser();
        for (const sender of senders) await send(sender, me);
        await send(me, target);

        const incoming = await t.request.get("/api/friends/requests/incoming?limit=2").set(me.auth);
        const outgoing = await t.request.get("/api/friends/requests/outgoing").set(me.auth);

        expect(incoming.body["data"].map((item: { user: { _id: string } }) => item.user._id)).toEqual([
            senders[2]?.id,
            senders[1]?.id,
        ]);
        expect(incoming.body["data"][0].since).toEqual(expect.any(String));
        expect(incoming.body["pagination"]).toMatchObject({ total: 3, totalPages: 2, hasNextPage: true });
        expect(outgoing.body["data"].map((item: { user: { _id: string } }) => item.user._id)).toEqual([target.id]);
    });

    it("a public account's friends list is open to anyone", async () => {
        const [owner, friend] = await pair();
        await befriend(friend, owner);

        const anonymous = await t.request.get(`/api/users/${owner.id}/friends`);
        const stranger = await t.request.get(`/api/users/${owner.id}/friends`).set((await createUser()).auth);

        for (const res of [anonymous, stranger]) {
            expect(res.status).toBe(200);
            expect(res.body["data"].map((user: { _id: string }) => user._id)).toEqual([friend.id]);
        }
    });

    it("a private account's friends list is 403 PRIVATE_ACCOUNT for strangers and open to self, followers and friends", async () => {
        const owner = await createUser({ isPrivate: true });
        const friend = await createUser();
        const follower = await createUser();
        const pendingFollower = await createUser();
        const stranger = await createUser();
        await befriend(friend, owner);
        await seedFollow(follower, owner);
        await seedFollow(pendingFollower, owner, { status: FollowStatus.PENDING });
        const url = `/api/users/${owner.id}/friends`;

        expectError(await t.request.get(url), 403, "PRIVATE_ACCOUNT");
        expectError(await t.request.get(url).set(stranger.auth), 403, "PRIVATE_ACCOUNT");
        expectError(await t.request.get(url).set(pendingFollower.auth), 403, "PRIVATE_ACCOUNT");
        for (const viewer of [owner, friend, follower]) {
            const res = await t.request.get(url).set(viewer.auth);
            expect(res.status).toBe(200);
            expect(res.body["data"].map((user: { _id: string }) => user._id)).toEqual([friend.id]);
        }
    });

    it("a friend of a private account can read its followers and following lists without following it", async () => {
        const owner = await createUser({ isPrivate: true });
        const friend = await createUser();
        const stranger = await createUser();
        const someone = await createUser();
        await seedFollow(someone, owner);
        await seedFollow(owner, someone);
        await befriend(friend, owner);

        for (const path of ["followers", "following"]) {
            expect((await t.request.get(`/api/users/${owner.id}/${path}`).set(friend.auth)).status).toBe(200);
            expectError(await t.request.get(`/api/users/${owner.id}/${path}`).set(stranger.auth), 403, "PRIVATE_ACCOUNT");
        }
    });

    it("a user that does not exist is 404 and a bad id is 400", async () => {
        const me = await createUser();

        expectError(await t.request.get(`/api/users/${new Types.ObjectId()}/friends`), 404, "USER_NOT_FOUND");
        expectError(await t.request.get("/api/users/nope/friends"), 400, "VALIDATION_ERROR");
        expectError(await t.request.get("/api/friends?limit=0").set(me.auth), 400, "VALIDATION_ERROR");
    });
});

describe("friends: status, mutual count and profile field", () => {
    it("reaches all five friendship statuses", async () => {
        const [alice, bob] = await pair();
        const read = async (who: TestUser, other: TestUser) => (await status(who, other)).body["data"].status;

        expect(await read(alice, bob)).toBe("none");

        await send(alice, bob);
        expect(await read(alice, bob)).toBe("request_sent");
        expect(await read(bob, alice)).toBe("request_received");

        await accept(bob, alice);
        expect(await read(alice, bob)).toBe("friends");
        expect(await read(bob, alice)).toBe("friends");

        await seedBlock(alice, bob);
        expect(await read(alice, bob)).toBe("blocked");
        expect(await read(bob, alice)).toBe("blocked");
    });

    it("rejects yourself, unknown users and anonymous callers", async () => {
        const [alice] = await pair();

        expectError(await status(alice, alice), 400, "CANNOT_FRIEND_SELF");
        expectError(
            await t.request.get(`/api/users/${new Types.ObjectId()}/friendship`).set(alice.auth),
            404,
            "USER_NOT_FOUND"
        );
        expectError(await t.request.get(`/api/users/${alice.id}/friendship`), 401, "NO_TOKEN");
        expectError(await t.request.get(`/api/users/${alice.id}/mutual-friends`), 401, "NO_TOKEN");
    });

    it("counts mutual friends with one intersection", async () => {
        const [alice, bob] = await pair();
        const [x, y, z, w] = [await createUser(), await createUser(), await createUser(), await createUser()];
        for (const friend of [x, y, z]) await seedFriends(alice, friend);
        for (const friend of [y, z, w]) await seedFriends(bob, friend);

        const res = await t.request.get(`/api/users/${bob.id}/mutual-friends`).set(alice.auth);
        const reverse = await t.request.get(`/api/users/${alice.id}/mutual-friends`).set(bob.auth);

        expect(res.status).toBe(200);
        expect(res.body["data"]).toEqual({ count: 2 });
        expect(reverse.body["data"]).toEqual({ count: 2 });
    });

    it("the mutual count is 0 when one or both have no friend list, and ignores each other", async () => {
        const [alice, bob] = await pair();
        expect((await t.request.get(`/api/users/${bob.id}/mutual-friends`).set(alice.auth)).body["data"]).toEqual({ count: 0 });

        await befriend(alice, bob);

        expect((await t.request.get(`/api/users/${bob.id}/mutual-friends`).set(alice.auth)).body["data"]).toEqual({ count: 0 });
        expectError(await t.request.get(`/api/users/${alice.id}/mutual-friends`).set(alice.auth), 400, "CANNOT_FRIEND_SELF");
    });

    it("profiles carry the additive friendship field", async () => {
        const [alice, bob] = await pair();
        const read = async (viewer: TestUser | null) => {
            const request = t.request.get(`/api/users/${bob.id}`);
            const res = await (viewer ? request.set(viewer.auth) : request);
            return res.body["data"].friendship;
        };

        expect(await read(null)).toBe("none");
        expect(await read(bob)).toBe("none");
        expect(await read(alice)).toBe("none");

        await send(alice, bob);
        expect(await read(alice)).toBe("request_sent");
        expect(await read(bob)).toBe("none");

        const byName = await t.request.get(`/api/users/username/${alice.userName}`).set(bob.auth);
        expect(byName.body["data"].friendship).toBe("request_received");

        await accept(bob, alice);
        expect(await read(alice)).toBe("friends");
        expect((await t.request.get(`/api/users/${bob.id}`).set(alice.auth)).body["data"]).toMatchObject({
            relationship: "none",
            friendship: "friends",
        });
    });
});

describe("friends: blocks seeded in the database", () => {
    it("the target blocked me: sending is 404 USER_NOT_FOUND and nothing is created", async () => {
        const [alice, bob] = await pair();
        await seedBlock(bob, alice);

        expectError(await send(alice, bob), 404, "USER_NOT_FOUND");

        expect(await FriendRequest.countDocuments({})).toBe(0);
        await settle(150);
        expect(await Notification.countDocuments({})).toBe(0);
    });

    it("I blocked the target: sending is 403 YOU_BLOCKED_USER", async () => {
        const [alice, bob] = await pair();
        await seedBlock(alice, bob);

        expectError(await send(alice, bob), 403, "YOU_BLOCKED_USER");

        expect(await FriendRequest.countDocuments({})).toBe(0);
    });

    it("when both blocked each other, the target-blocked-me rule wins", async () => {
        const [alice, bob] = await pair();
        await seedBlock(alice, bob);
        await seedBlock(bob, alice);

        expectError(await send(alice, bob), 404, "USER_NOT_FOUND");
    });

    it("a block wins over already-friends", async () => {
        const [alice, bob] = await pair();
        await seedFriends(alice, bob);
        await seedBlock(bob, alice);

        expectError(await send(alice, bob), 404, "USER_NOT_FOUND");
        await t.db.models.Block.deleteMany({});
        await seedBlock(alice, bob);
        expectError(await send(alice, bob), 403, "YOU_BLOCKED_USER");
    });

    it("a block wins over a pending request, and the reverse send does not auto-accept", async () => {
        const [alice, bob] = await pair();
        await seedFriendRequest(alice, bob);
        await seedBlock(bob, alice);

        expectError(await send(bob, alice), 403, "YOU_BLOCKED_USER");
        expectError(await send(alice, bob), 404, "USER_NOT_FOUND");

        expect(await pendingBetween(alice, bob)).toBe(1);
        expect(await friendsOf(alice)).toEqual([]);
        expect(await friendsOf(bob)).toEqual([]);
    });

    it("accept follows the same block rules and keeps the request", async () => {
        const [alice, bob] = await pair();
        await seedFriendRequest(alice, bob);
        await seedBlock(alice, bob);

        expectError(await accept(bob, alice), 404, "USER_NOT_FOUND");
        await t.db.models.Block.deleteMany({});
        await seedBlock(bob, alice);
        expectError(await accept(bob, alice), 403, "YOU_BLOCKED_USER");

        expect(await pendingBetween(alice, bob)).toBe(1);
        expect(await friendsOf(bob)).toEqual([]);
    });

    it("the friends list and the mutual count follow the same block rules", async () => {
        const [alice, bob] = await pair();
        await seedBlock(bob, alice);

        expectError(await t.request.get(`/api/users/${bob.id}/friends`).set(alice.auth), 404, "USER_NOT_FOUND");
        expectError(await t.request.get(`/api/users/${bob.id}/mutual-friends`).set(alice.auth), 404, "USER_NOT_FOUND");
        expectError(await t.request.get(`/api/users/${alice.id}/friends`).set(bob.auth), 403, "YOU_BLOCKED_USER");
        expectError(await t.request.get(`/api/users/${alice.id}/mutual-friends`).set(bob.auth), 403, "YOU_BLOCKED_USER");
    });

    it("decline, cancel and unfriend still work for cleanup", async () => {
        const [alice, bob] = await pair();
        const carol = await createUser();
        await seedFriendRequest(alice, bob);
        await seedFriends(alice, carol);
        await seedBlock(alice, bob);
        await seedBlock(alice, carol);

        expect((await decline(bob, alice)).status).toBe(200);
        expect((await unfriend(alice, carol)).status).toBe(200);
    });
});

describe("friends: audience access", () => {
    const seedPost = (owner: TestUser, visibility: PostVisibility) =>
        Post.create({ userId: owner.id, content: "a post for the audience", visibility });

    it("a friend can read a followers-only post without following, a stranger cannot", async () => {
        const [owner, friend] = await pair();
        const stranger = await createUser();
        await befriend(friend, owner);
        const post = await seedPost(owner, PostVisibility.FOLLOWERS);

        const allowed = await t.request.get(`/api/posts/${post.id}`).set(friend.auth);

        expect(allowed.status).toBe(200);
        expect(allowed.body["data"]._id).toBe(post.id);
        expectError(await t.request.get(`/api/posts/${post.id}`).set(stranger.auth), 403, "FOLLOWERS_ONLY_POST");
        expectError(await t.request.get(`/api/posts/${post.id}`), 403, "FOLLOWERS_ONLY_POST");
    });

    it("a friend can read a public-visibility post of a private account, a stranger cannot", async () => {
        const owner = await createUser({ isPrivate: true });
        const friend = await createUser();
        const stranger = await createUser();
        await befriend(friend, owner);
        const post = await seedPost(owner, PostVisibility.PUBLIC);

        expect((await t.request.get(`/api/posts/${post.id}`).set(friend.auth)).status).toBe(200);
        expectError(await t.request.get(`/api/posts/${post.id}`).set(stranger.auth), 403, "FOLLOWERS_ONLY_POST");
    });

    it("friends still cannot see only-me posts", async () => {
        const [owner, friend] = await pair();
        await befriend(friend, owner);
        const post = await seedPost(owner, PostVisibility.ONLY_ME);

        expectError(await t.request.get(`/api/posts/${post.id}`).set(friend.auth), 404, "POST_NOT_FOUND");
    });

    it("after an unfriend the access is gone", async () => {
        const [owner, friend] = await pair();
        await befriend(friend, owner);
        const post = await seedPost(owner, PostVisibility.FOLLOWERS);
        await unfriend(owner, friend);

        expectError(await t.request.get(`/api/posts/${post.id}`).set(friend.auth), 403, "FOLLOWERS_ONLY_POST");
    });

    it("a pending friend request gives no access", async () => {
        const [owner, requester] = await pair();
        await send(requester, owner);
        const post = await seedPost(owner, PostVisibility.FOLLOWERS);

        expectError(await t.request.get(`/api/posts/${post.id}`).set(requester.auth), 403, "FOLLOWERS_ONLY_POST");
    });

    it("a block removes follower and friend access to followers-only content", async () => {
        const [owner, viewer] = await pair();
        const follower = await createUser();
        await seedFriends(owner, viewer);
        await seedFollow(follower, owner);
        const post = await seedPost(owner, PostVisibility.FOLLOWERS);
        await seedBlock(owner, viewer);
        await seedBlock(follower, owner);

        expectError(await t.request.get(`/api/posts/${post.id}`).set(viewer.auth), 403, "FOLLOWERS_ONLY_POST");
        expectError(await t.request.get(`/api/posts/${post.id}`).set(follower.auth), 403, "FOLLOWERS_ONLY_POST");
        expect((await t.request.get(`/api/posts/${post.id}`).set(owner.auth)).status).toBe(200);
    });

    it("an accepted follower keeps working as before", async () => {
        const [owner, follower] = await pair();
        await seedFollow(follower, owner);
        const post = await seedPost(owner, PostVisibility.FOLLOWERS);

        expect((await t.request.get(`/api/posts/${post.id}`).set(follower.auth)).status).toBe(200);
    });

    it("a friend can comment on a private account's post", async () => {
        const owner = await createUser({ isPrivate: true });
        const friend = await createUser();
        await befriend(friend, owner);
        const post = await seedPost(owner, PostVisibility.PUBLIC);

        const res = await t.request.post(`/api/posts/${post.id}/comments`).set(friend.auth).send({ content: "hi there" });

        expect(res.status).toBe(201);
    });
});

describe("friends: indexes", () => {
    it("declares the unique pairKey index and the three listing indexes", async () => {
        await FriendRequest.init();
        await FriendList.init();

        const requests = await FriendRequest.collection.indexes();
        const lists = await FriendList.collection.indexes();

        expect(requests.find((index) => index.name === "pairKey_1")?.unique).toBe(true);
        expect(requests.map((index) => index.name)).toEqual(
            expect.arrayContaining([
                "senderId_1_receiverId_1",
                "receiverId_1_createdAt_-1__id_-1",
                "senderId_1_createdAt_-1__id_-1",
            ])
        );
        expect(lists.find((index) => index.name === "userId_1")?.unique).toBe(true);
    });
});

describe("friends: rate limit", () => {
    it("friend mutations: 100 per hour per user, shared by every friend mutation", async () => {
        const me = await createUser();
        const other = await createUser();
        for (let attempt = 1; attempt <= 100; attempt += 1) {
            expect((await decline(me, other)).status).toBe(404);
        }

        const limited = await decline(me, other);
        expectError(limited, 429, "RATE_LIMITED");
        expectError(await send(me, other), 429, "RATE_LIMITED");
        expect((await t.request.get("/api/friends").set(me.auth)).status).toBe(200);
        expect((await decline(other, me)).status).toBe(404);
    });
});

describe("M7 follow-up: the real user search query uses the userName index", () => {
    it("explain on the query with its sort, skip and limit is an index scan on userName", async () => {
        await createUser({ userName: "alice1" });
        await createUser({ userName: "bob" });

        const plan = await searchQueryPlan(t.container, "ali", [new Types.ObjectId().toString()]);

        expect(plan).toContain("IXSCAN");
        expect(plan).toContain('"indexName":"userName_1"');
        expect(plan).not.toContain("COLLSCAN");
    });
});
