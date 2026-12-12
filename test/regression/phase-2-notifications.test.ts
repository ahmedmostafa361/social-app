import { Types } from "mongoose";
import { describe, expect, it, vi } from "vitest";
import { NotificationTargetType, NotificationType } from "../../src/modules/notification/enum/enum.js";
import type { NotifyInput } from "../../src/modules/notification/service/notification.service.js";
import { FollowStatus } from "../../src/modules/user/enum/enum.js";
import { expectError, settle, useTestApp } from "../helpers/app.js";
import { repositories, services } from "../helpers/internals.js";
import { createUser, seedBlock, type TestUser } from "../helpers/users.js";

const t = useTestApp();
const { User, Post, Comment, Notification } = t.db.models;
const repos = repositories(t.container);

const token = (n: number): string => `fcm-device-token-${String(n).padStart(6, "0")}`;

const login = (user: TestUser, fcmToken?: string) =>
    t.request
        .post("/api/auth/login")
        .send({ email: user.email, password: user.password, ...(fcmToken ? { fcmToken } : {}) });

const sessionIdOf = (res: { body: Record<string, any> }): string => String(res.body.data.refreshToken).split(".")[0] ?? "";

const giveTokens = (user: TestUser, ...tokens: string[]) => User.updateOne({ _id: user.id }, { $set: { fcmTokens: tokens } });

const follow = (who: TestUser, target: TestUser) => t.request.post(`/api/users/${target.id}/follow`).set(who.auth);
const unfollow = (who: TestUser, target: TestUser) => t.request.delete(`/api/users/${target.id}/follow`).set(who.auth);

const notificationsOf = (user: TestUser, filter: Record<string, unknown> = {}) =>
    Notification.find({ recipientId: user.id, ...filter }).sort({ createdAt: 1 }).lean();

const seedPost = (owner: TestUser) => Post.create({ userId: owner.id, content: "a post to comment on" });
const comment = (who: TestUser, postId: string, content = "a comment") =>
    t.request.post(`/api/posts/${postId}/comments`).set(who.auth).send({ content });

describe("login notification", () => {
    it("pushes NEW_LOGIN to the user's other tokens only, and stores one document", async () => {
        const me = await createUser();
        await login(me, token(1));
        await settle(150);
        expect(t.fakes.push.sent).toHaveLength(0);

        const res = await login(me, token(2));

        expect(res.status).toBe(200);
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        const sessionId = sessionIdOf(res);
        expect(t.fakes.push.sent[0]).toEqual({
            tokens: [token(1)],
            message: {
                title: "New login",
                body: expect.any(String),
                data: {
                    notificationId: expect.any(String),
                    type: NotificationType.NEW_LOGIN,
                    targetType: NotificationTargetType.SESSION,
                    targetId: sessionId,
                },
            },
        });
        const stored = await notificationsOf(me, { type: "NEW_LOGIN", targetId: sessionId });
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({ senderId: null, targetType: "SESSION", isRead: false });
        expect(String(stored[0]?._id)).toBe(t.fakes.push.sent[0]?.message.data?.["notificationId"]);
    });

    it("stores a NEW_LOGIN for a login without a token and pushes to the user's existing tokens", async () => {
        const me = await createUser();
        await giveTokens(me, token(1));

        const res = await login(me);

        expect(res.status).toBe(200);
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        expect(t.fakes.push.sent[0]?.tokens).toEqual([token(1)]);
        expect(await notificationsOf(me, { type: "NEW_LOGIN" })).toHaveLength(1);
    });

    it("creates a NEW_LOGIN for a Google login too", async () => {
        const me = await createUser({ email: "gina@example.test" });
        await giveTokens(me, token(1));
        t.fakes.google.register("g-token", { email: "gina@example.test", sub: "g-sub" });

        const res = await t.request.post("/api/auth/google").send({ idToken: "g-token", fcmToken: token(2) });

        expect(res.status).toBe(200);
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        expect(t.fakes.push.sent[0]?.tokens).toEqual([token(1)]);
        expect(await notificationsOf(me, { type: "NEW_LOGIN", targetId: sessionIdOf(res) })).toHaveLength(1);
    });

    it("still logs in when the push provider throws", async () => {
        const me = await createUser();
        await giveTokens(me, token(1));
        t.fakes.push.failNext();

        const res = await login(me, token(2));

        expect(res.status).toBe(200);
        await vi.waitFor(async () => expect(await notificationsOf(me, { type: "NEW_LOGIN" })).toHaveLength(1));
        expect(await t.db.sessionCount(me.id)).toBe(2);
    });

    it("stores the notification but sends no push when pushNotifications is off", async () => {
        const me = await createUser({ pushNotifications: false });
        await giveTokens(me, token(1));

        const res = await login(me, token(2));

        expect(res.status).toBe(200);
        await vi.waitFor(async () => expect(await notificationsOf(me, { type: "NEW_LOGIN" })).toHaveLength(1));
        await settle(150);
        expect(t.fakes.push.sent).toHaveLength(0);
    });

    it("treats a missing pushNotifications setting as on", async () => {
        const me = await createUser();
        await t.db.unsetPushSetting(me.id);
        expect((await User.collection.findOne({ _id: new Types.ObjectId(me.id) }))?.["settings"]).not.toHaveProperty("pushNotifications");
        await giveTokens(me, token(1));

        const settings = await t.request.get("/api/users/me/settings").set(me.auth);
        const res = await login(me, token(2));

        expect(settings.body.data.pushNotifications).toBe(true);
        expect(res.status).toBe(200);
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        expect(t.fakes.push.sent[0]?.tokens).toEqual([token(1)]);
    });

    it("a failed login creates no notification", async () => {
        const me = await createUser();

        const res = await t.request.post("/api/auth/login").send({ email: me.email, password: "WrongPassword1" });

        expect(res.status).toBe(401);
        await settle(100);
        expect(await Notification.countDocuments({ recipientId: me.id })).toBe(0);
    });
});

describe("settings: pushNotifications", () => {
    it("is saved, returned and validated", async () => {
        const me = await createUser();

        const res = await t.request.patch("/api/users/me/settings").set(me.auth).send({ pushNotifications: false });

        expect(res.status).toBe(200);
        expect(res.body.data.pushNotifications).toBe(false);
        expect((await User.findById(me.id).lean())?.settings.pushNotifications).toBe(false);
        expect((await t.request.get("/api/users/me/settings").set(me.auth)).body.data.pushNotifications).toBe(false);
        expectError(await t.request.patch("/api/users/me/settings").set(me.auth).send({ pushNotifications: "no" }), 400, "VALIDATION_ERROR");
    });
});

describe("follow notifications", () => {
    it("a public follow creates FOLLOW and pushes it", async () => {
        const me = await createUser();
        const target = await createUser();
        await giveTokens(target, token(1));

        const res = await follow(me, target);

        expect(res.status).toBe(201);
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        const stored = await notificationsOf(target);
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({ type: "FOLLOW", targetType: "USER", isRead: false });
        expect(String(stored[0]?.senderId)).toBe(me.id);
        expect(String(stored[0]?.targetId)).toBe(me.id);
        expect(t.fakes.push.sent[0]).toEqual({
            tokens: [token(1)],
            message: {
                title: "New follower",
                body: `${me.userName} started following you`,
                data: { notificationId: String(stored[0]?._id), type: "FOLLOW", targetType: "USER", targetId: me.id },
            },
        });
        expect(await notificationsOf(me)).toHaveLength(0);
    });

    it("a private follow creates FOLLOW_REQUEST, and cancelling it removes the notification", async () => {
        const me = await createUser();
        const target = await createUser({ isPrivate: true });

        expect((await follow(me, target)).status).toBe(202);
        await vi.waitFor(async () => expect(await notificationsOf(target, { type: "FOLLOW_REQUEST" })).toHaveLength(1));

        const res = await unfollow(me, target);

        expect(res.status).toBe(200);
        expect(await notificationsOf(target)).toHaveLength(0);
    });

    it("declining a follow request removes the notification", async () => {
        const me = await createUser();
        const target = await createUser({ isPrivate: true });
        await follow(me, target);
        await vi.waitFor(async () => expect(await notificationsOf(target)).toHaveLength(1));

        const res = await t.request.delete(`/api/users/me/follow-requests/${me.id}`).set(target.auth);

        expect(res.status).toBe(200);
        expect(await notificationsOf(target)).toHaveLength(0);
        expect(await notificationsOf(me)).toHaveLength(0);
    });

    it("accepting removes FOLLOW_REQUEST and sends FOLLOW_ACCEPTED to the requester", async () => {
        const me = await createUser();
        const target = await createUser({ isPrivate: true });
        await giveTokens(me, token(1));
        await follow(me, target);
        await vi.waitFor(async () => expect(await notificationsOf(target)).toHaveLength(1));

        const res = await t.request.post(`/api/users/me/follow-requests/${me.id}/accept`).set(target.auth);

        expect(res.status).toBe(200);
        expect(await notificationsOf(target)).toHaveLength(0);
        await vi.waitFor(async () => expect(await notificationsOf(me, { type: "FOLLOW_ACCEPTED" })).toHaveLength(1));
        const [accepted] = await notificationsOf(me);
        expect(String(accepted?.senderId)).toBe(target.id);
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        expect(t.fakes.push.sent[0]?.tokens).toEqual([token(1)]);
        expect(t.fakes.push.sent[0]?.message.body).toBe(`${target.userName} accepted your follow request`);
    });

    it("switching to public accepts all requests: requests removed, each requester gets FOLLOW_ACCEPTED", async () => {
        const target = await createUser({ isPrivate: true });
        const first = await createUser();
        const second = await createUser();
        await follow(first, target);
        await follow(second, target);
        await vi.waitFor(async () => expect(await notificationsOf(target, { type: "FOLLOW_REQUEST" })).toHaveLength(2));

        const res = await t.request.patch("/api/users/me/settings").set(target.auth).send({ isPrivate: false });

        expect(res.body.data.acceptedFollowRequests).toBe(2);
        expect(await notificationsOf(target)).toHaveLength(0);
        for (const requester of [first, second]) {
            await vi.waitFor(async () => expect(await notificationsOf(requester, { type: "FOLLOW_ACCEPTED" })).toHaveLength(1));
        }
    });

    it("follow, unfollow, follow leaves one document and sends one push", async () => {
        const me = await createUser();
        const target = await createUser();
        await giveTokens(target, token(1));

        await follow(me, target);
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        const [first] = await notificationsOf(target);
        await t.request.patch(`/api/notifications/${String(first?._id)}/read`).set(target.auth);
        await unfollow(me, target);
        await settle(50);
        await follow(me, target);

        await vi.waitFor(async () => expect((await notificationsOf(target))[0]?.isRead).toBe(false));
        await settle(150);
        const after = await notificationsOf(target);
        expect(after).toHaveLength(1);
        expect(String(after[0]?._id)).toBe(String(first?._id));
        expect(after[0]!.createdAt.getTime()).toBeGreaterThan(first!.createdAt.getTime());
        expect(t.fakes.push.sent).toHaveLength(1);
    });

    it("two concurrent follows leave one follow and one notification", async () => {
        const me = await createUser();
        const target = await createUser();

        const results = await Promise.all([follow(me, target), follow(me, target)]);

        expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
        await vi.waitFor(async () => expect(await notificationsOf(target)).toHaveLength(1));
        await settle(100);
        expect(await notificationsOf(target)).toHaveLength(1);
    });

    it("concurrent upserts of the same follow notification leave one document and one push", async () => {
        const me = await createUser();
        const target = await createUser();
        await giveTokens(target, token(1));
        const input: NotifyInput = {
            type: NotificationType.FOLLOW,
            recipientId: target.id,
            senderId: me.id,
            targetType: NotificationTargetType.USER,
            targetId: me.id,
        };
        const { notifications } = services(t.container);

        await Promise.all(
            Array.from({ length: 6 }, () => notifications.notify(input))
        );

        expect(await notificationsOf(target)).toHaveLength(1);
        expect(t.fakes.push.sent).toHaveLength(1);
    });

    it("has a partial unique index on the upsert types and a 90 day TTL index", async () => {
        const indexes = await Notification.collection.indexes();

        const unique = indexes.find((index) => index.name === "upsert_types_unique");
        expect(unique).toMatchObject({
            key: { recipientId: 1, senderId: 1, type: 1, targetId: 1 },
            unique: true,
            partialFilterExpression: { type: { $in: ["FOLLOW", "FOLLOW_REQUEST", "FRIEND_REQUEST"] } },
        });
        expect(indexes.find((index) => index.name === "createdAt_ttl_90d")).toMatchObject({
            key: { createdAt: 1 },
            expireAfterSeconds: 7776000,
        });
        expect(indexes.some((index) => JSON.stringify(index.key) === JSON.stringify({ recipientId: 1, createdAt: -1, _id: -1 }))).toBe(true);
        expect(indexes.some((index) => JSON.stringify(index.key) === JSON.stringify({ recipientId: 1, isRead: 1 }))).toBe(true);
    });

    it("the partial index does not apply to COMMENT, so repeated comments each get a notification", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);

        await comment(me, String(post._id), "one");
        await comment(me, String(post._id), "two");

        await vi.waitFor(async () => expect(await notificationsOf(owner, { type: "COMMENT" })).toHaveLength(2));
    });

    it("creates nothing between users in a block relation, in either direction", async () => {
        const me = await createUser();
        const target = await createUser();
        await seedBlock(target, me);

        await follow(me, target);
        await settle(150);
        expect(await Notification.countDocuments()).toBe(0);

        await unfollow(me, target);
        await t.db.models.Block.deleteMany({});
        await seedBlock(me, target);
        await follow(me, target);
        await settle(150);
        expect(await Notification.countDocuments()).toBe(0);
    });

    it("the follow itself succeeds when the notification step fails", async () => {
        const me = await createUser();
        const target = await createUser();
        vi.spyOn(repos.notifications, "upsertUnique").mockRejectedValue(new Error("database is down"));

        const res = await follow(me, target);

        expect(res.status).toBe(201);
        await settle(150);
        expect(await t.db.follow(me.id, target.id)).toMatchObject({ status: FollowStatus.ACCEPTED });
        expect(await Notification.countDocuments()).toBe(0);
    });
});

describe("comment notifications", () => {
    it("stores COMMENT for the post owner with the post link and pushes it", async () => {
        const owner = await createUser();
        const me = await createUser();
        await giveTokens(owner, token(1));
        const post = await seedPost(owner);

        const res = await comment(me, String(post._id), "Great post!");

        expect(res.status).toBe(201);
        await vi.waitFor(async () => expect(await notificationsOf(owner)).toHaveLength(1));
        const [stored] = await notificationsOf(owner);
        expect(stored).toMatchObject({ type: "COMMENT", targetType: "COMMENT", isRead: false });
        expect(String(stored?.targetId)).toBe(res.body.data._id);
        expect(String(stored?.postId)).toBe(String(post._id));
        expect(String(stored?.senderId)).toBe(me.id);
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        expect(t.fakes.push.sent[0]?.message.data?.["notificationId"]).toBe(String(stored?._id));
    });

    it("creates nothing when the owner comments on their own post", async () => {
        const owner = await createUser();
        await giveTokens(owner, token(1));
        const post = await seedPost(owner);

        const res = await comment(owner, String(post._id));

        expect(res.status).toBe(201);
        await settle(150);
        expect(await Notification.countDocuments()).toBe(0);
        expect(t.fakes.push.sent).toHaveLength(0);
    });

    it("creates nothing when a block exists between the commenter and the owner", async () => {
        const owner = await createUser();
        const me = await createUser();
        const other = await createUser();
        await seedBlock(owner, me);
        await seedBlock(other, owner);
        const post = await seedPost(owner);

        expectError(await comment(me, String(post._id)), 404, "POST_NOT_FOUND");
        expectError(await comment(other, String(post._id)), 404, "POST_NOT_FOUND");

        await settle(150);
        expect(await Notification.countDocuments()).toBe(0);
    });

    it("deleting the comment removes its notification, whoever deletes it", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const first = await comment(me, String(post._id), "first");
        const second = await comment(me, String(post._id), "second");
        await vi.waitFor(async () => expect(await notificationsOf(owner)).toHaveLength(2));

        expect((await t.request.delete(`/api/comments/${first.body.data._id}`).set(me.auth)).status).toBe(200);
        expect(await notificationsOf(owner)).toHaveLength(1);

        expect((await t.request.delete(`/api/comments/${second.body.data._id}`).set(owner.auth)).status).toBe(200);
        expect(await notificationsOf(owner)).toHaveLength(0);
        expect(await Comment.countDocuments({ isDeleted: false })).toBe(0);
    });

    it("sends no push but stores the notification when the owner turned pushes off", async () => {
        const owner = await createUser({ pushNotifications: false });
        const me = await createUser();
        await giveTokens(owner, token(1));
        const post = await seedPost(owner);

        await comment(me, String(post._id));

        await vi.waitFor(async () => expect(await notificationsOf(owner)).toHaveLength(1));
        await settle(100);
        expect(t.fakes.push.sent).toHaveLength(0);
    });
});

describe("NotificationService rules", () => {
    const { notifications } = services(t.container);
    const base = (
        recipient: TestUser,
        sender: TestUser | null,
        type: NotificationType,
        targetId = new Types.ObjectId()
    ): NotifyInput => ({
        type,
        recipientId: recipient.id,
        senderId: sender?.id ?? null,
        targetType: NotificationTargetType.COMMENT,
        targetId,
    });

    it("drops a notification whose sender is the recipient", async () => {
        const me = await createUser();

        await notifications.notify(base(me, me, NotificationType.COMMENT));

        expect(await Notification.countDocuments()).toBe(0);
    });

    it("keeps one notification per recipient, and REPLY beats COMMENT", async () => {
        const owner = await createUser();
        const me = await createUser();
        const other = await createUser();
        const target = new Types.ObjectId();

        await notifications.notify([
            base(owner, me, NotificationType.COMMENT, target),
            base(owner, me, NotificationType.REPLY, target),
            base(other, me, NotificationType.COMMENT, target),
            base(me, me, NotificationType.REPLY, target),
        ]);

        const stored = await Notification.find().lean();
        expect(stored.map((item) => `${String(item.recipientId)}:${item.type}`).sort()).toEqual(
            [`${owner.id}:REPLY`, `${other.id}:COMMENT`].sort()
        );
    });

    it("never throws into the caller when scheduling or when delivery fails", async () => {
        const me = await createUser();
        const other = await createUser();
        vi.spyOn(services(t.container).access, "isBlockedEitherWay").mockRejectedValue(new Error("database is down"));

        expect(() => notifications.notifyInBackground(base(other, me, NotificationType.COMMENT))).not.toThrow();
        await expect(notifications.notify(base(other, me, NotificationType.COMMENT))).resolves.toBeUndefined();

        await settle(100);
        expect(await Notification.countDocuments()).toBe(0);
    });

    it("remove() never throws and only deletes the exact match", async () => {
        const owner = await createUser();
        const me = await createUser();
        const target = new Types.ObjectId();
        await notifications.notify([base(owner, me, NotificationType.COMMENT, target)]);
        await notifications.notify([base(owner, me, NotificationType.COMMENT, new Types.ObjectId())]);

        await notifications.remove({
            recipientId: owner.id,
            senderId: me.id,
            type: NotificationType.COMMENT,
            targetId: target,
        });

        const left = await Notification.find().lean();
        expect(left).toHaveLength(1);
        expect(String(left[0]?.targetId)).not.toBe(String(target));
    });
});

describe("notification endpoints", () => {
    const seed = async (recipient: TestUser, count: number, extra: Record<string, unknown> = {}, startAt = Date.now() - 100_000) => {
        const rows: { _id: Types.ObjectId }[] = [];
        for (let n = 0; n < count; n += 1) {
            rows.push(
                await Notification.create({
                    recipientId: recipient.id,
                    senderId: null,
                    type: NotificationType.NEW_LOGIN,
                    targetType: NotificationTargetType.SESSION,
                    targetId: new Types.ObjectId(),
                    createdAt: new Date(startAt + n * 1000),
                    ...extra,
                })
            );
        }
        return rows;
    };
    const list = (user: TestUser, query = "") => t.request.get(`/api/notifications${query}`).set(user.auth);

    it("requires authentication on every route", async () => {
        const id = new Types.ObjectId().toString();

        for (const res of await Promise.all([
            t.request.get("/api/notifications"),
            t.request.get("/api/notifications/unread-count"),
            t.request.patch("/api/notifications/read-all"),
            t.request.patch(`/api/notifications/${id}/read`),
            t.request.delete(`/api/notifications/${id}`),
        ])) {
            expectError(res, 401, "NO_TOKEN");
        }
    });

    it("lists newest first with cursor pagination that stays stable when new notifications arrive", async () => {
        const me = await createUser();
        const rows = await seed(me, 5);

        const first = await list(me, "?limit=2");

        expect(first.status).toBe(200);
        expect(first.body.data.map((item: any) => item._id)).toEqual([String(rows[4]?._id), String(rows[3]?._id)]);
        expect(first.body.pagination.hasNextPage).toBe(true);
        expect(typeof first.body.pagination.nextCursor).toBe("string");

        await Notification.create({
            recipientId: me.id,
            senderId: null,
            type: NotificationType.NEW_LOGIN,
            targetType: NotificationTargetType.SESSION,
            targetId: new Types.ObjectId(),
        });

        const second = await list(me, `?limit=2&cursor=${first.body.pagination.nextCursor}`);
        expect(second.body.data.map((item: any) => item._id)).toEqual([String(rows[2]?._id), String(rows[1]?._id)]);
        expect(second.body.pagination.hasNextPage).toBe(true);

        const third = await list(me, `?limit=2&cursor=${second.body.pagination.nextCursor}`);
        expect(third.body.data.map((item: any) => item._id)).toEqual([String(rows[0]?._id)]);
        expect(third.body.pagination).toEqual({ nextCursor: null, hasNextPage: false });
    });

    it("never repeats or skips notifications that share a timestamp", async () => {
        const me = await createUser();
        const at = Date.now() - 50_000;
        const rows = await Promise.all(Array.from({ length: 5 }, () => seed(me, 1, {}, at).then(([row]) => row)));
        const seen: string[] = [];
        let cursor = "";

        for (let page = 0; page < 5; page += 1) {
            const res = await list(me, `?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
            seen.push(...res.body.data.map((item: any) => item._id));
            if (!res.body.pagination.hasNextPage) break;
            cursor = res.body.pagination.nextCursor;
        }

        expect(seen).toHaveLength(5);
        expect(new Set(seen)).toEqual(new Set(rows.map((row) => String(row?._id))));
    });

    it("returns the view shape with the sender profile, and null sender for system notifications", async () => {
        const me = await createUser();
        const sender = await createUser();
        const postId = new Types.ObjectId();
        const commentId = new Types.ObjectId();
        await Notification.create({
            recipientId: me.id,
            senderId: sender.id,
            type: NotificationType.COMMENT,
            targetType: NotificationTargetType.COMMENT,
            targetId: commentId,
            postId,
            createdAt: new Date(Date.now() - 1000),
        });
        await seed(me, 1);

        const res = await list(me);

        expect(res.body.data).toHaveLength(2);
        const [commentItem, system] = res.body.data;
        expect(system).toMatchObject({ type: "NEW_LOGIN", isRead: false, sender: null, target: { type: "SESSION" } });
        expect(Object.keys(system).sort()).toEqual(["_id", "createdAt", "isRead", "sender", "target", "type"]);
        expect(commentItem).toMatchObject({
            type: "COMMENT",
            isRead: false,
            target: { type: "COMMENT", id: String(commentId), postId: String(postId) },
            sender: { _id: sender.id, userName: sender.userName, isPrivate: false },
        });
        expect(commentItem.sender.email).toBeUndefined();
    });

    it("shows only the caller's own notifications", async () => {
        const me = await createUser();
        const other = await createUser();
        await seed(me, 2);
        await seed(other, 3);

        expect((await list(me)).body.data).toHaveLength(2);
        expect((await list(other)).body.data).toHaveLength(3);
    });

    it("filters out senders in a block relation, in the list and in the unread count", async () => {
        const me = await createUser();
        const blockedByMe = await createUser();
        const blockedMe = await createUser();
        const friendly = await createUser();
        await seedBlock(me, blockedByMe);
        await seedBlock(blockedMe, me);
        for (const sender of [blockedByMe, blockedMe, friendly]) {
            await Notification.create({
                recipientId: me.id,
                senderId: sender.id,
                type: NotificationType.FOLLOW,
                targetType: NotificationTargetType.USER,
                targetId: sender.id,
            });
        }

        const res = await list(me);

        expect(res.body.data.map((item: any) => item.sender._id)).toEqual([friendly.id]);
        expect((await t.request.get("/api/notifications/unread-count").set(me.auth)).body.data).toEqual({ count: 1 });
    });

    it("rejects a malformed cursor and bad limits with 400", async () => {
        const me = await createUser();
        const validShape = Buffer.from(JSON.stringify({ t: 1, id: "not-an-object-id" })).toString("base64url");
        const badCursors = [
            "garbage",
            "%%%",
            Buffer.from("not json").toString("base64url"),
            Buffer.from(JSON.stringify({ t: "x", id: new Types.ObjectId().toString() })).toString("base64url"),
            Buffer.from(JSON.stringify(["a"])).toString("base64url"),
            validShape,
        ];

        for (const cursor of badCursors) {
            const res = await list(me, `?cursor=${encodeURIComponent(cursor)}`);
            expectError(res, 400, "VALIDATION_ERROR");
            expect(res.body.details.issues[0].path).toBe("cursor");
        }
        expectError(await list(me, "?cursor="), 400, "VALIDATION_ERROR");
        expectError(await list(me, "?limit=0"), 400, "VALIDATION_ERROR");
        expectError(await list(me, "?limit=51"), 400, "VALIDATION_ERROR");
        expect((await list(me, "?limit=50")).status).toBe(200);
    });

    it("counts unread, marks one as read, then marks all", async () => {
        const me = await createUser();
        const rows = await seed(me, 3);
        const count = async () => (await t.request.get("/api/notifications/unread-count").set(me.auth)).body.data.count;
        expect(await count()).toBe(3);

        const one = await t.request.patch(`/api/notifications/${String(rows[0]?._id)}/read`).set(me.auth);

        expect(one.status).toBe(200);
        expect(one.body.data).toEqual({ _id: String(rows[0]?._id), isRead: true });
        expect(await count()).toBe(2);
        expect((await t.request.patch(`/api/notifications/${String(rows[0]?._id)}/read`).set(me.auth)).status).toBe(200);

        const all = await t.request.patch("/api/notifications/read-all").set(me.auth);

        expect(all.status).toBe(200);
        expect(all.body.data).toEqual({ updated: 2 });
        expect(await count()).toBe(0);
        expect(await Notification.countDocuments({ recipientId: me.id, isRead: false })).toBe(0);
        expect((await t.request.patch("/api/notifications/read-all").set(me.auth)).body.data).toEqual({ updated: 0 });
    });

    it("mark-all-read leaves other users' notifications alone", async () => {
        const me = await createUser();
        const other = await createUser();
        await seed(me, 1);
        await seed(other, 2);

        await t.request.patch("/api/notifications/read-all").set(me.auth);

        expect(await Notification.countDocuments({ recipientId: other.id, isRead: false })).toBe(2);
    });

    it("deletes one notification", async () => {
        const me = await createUser();
        const rows = await seed(me, 2);

        const res = await t.request.delete(`/api/notifications/${String(rows[0]?._id)}`).set(me.auth);

        expect(res.status).toBe(200);
        expect((await Notification.find({ recipientId: me.id }).lean()).map((row) => String(row._id))).toEqual([String(rows[1]?._id)]);
        expectError(await t.request.delete(`/api/notifications/${String(rows[0]?._id)}`).set(me.auth), 404, "NOTIFICATION_NOT_FOUND");
    });

    it("gives 404 for another user's notification on read and delete, and changes nothing", async () => {
        const me = await createUser();
        const other = await createUser();
        const [row] = await seed(other, 1);

        expectError(await t.request.patch(`/api/notifications/${String(row?._id)}/read`).set(me.auth), 404, "NOTIFICATION_NOT_FOUND");
        expectError(await t.request.delete(`/api/notifications/${String(row?._id)}`).set(me.auth), 404, "NOTIFICATION_NOT_FOUND");
        expectError(
            await t.request.patch(`/api/notifications/${new Types.ObjectId().toString()}/read`).set(me.auth),
            404,
            "NOTIFICATION_NOT_FOUND"
        );

        const stored = await Notification.findById(row?._id).lean();
        expect(stored?.isRead).toBe(false);
    });

    it("is never cached", async () => {
        const me = await createUser();
        await seed(me, 1);

        const res = await list(me);

        expect(res.status).toBe(200);
        expect(res.headers["x-cache"]).toBeUndefined();
        expect(res.headers["cache-control"] ?? "").not.toContain("max-age");
    });

    it("rejects a bad notification id with 400", async () => {
        const me = await createUser();

        expectError(await t.request.patch("/api/notifications/abc/read").set(me.auth), 400, "VALIDATION_ERROR");
        expectError(await t.request.delete("/api/notifications/abc").set(me.auth), 400, "VALIDATION_ERROR");
    });
});
