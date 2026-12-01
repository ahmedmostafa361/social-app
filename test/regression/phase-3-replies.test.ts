import { Types } from "mongoose";
import { NotificationType } from "../../src/modules/notification/enum/enum.js";
import { describe, expect, it, vi } from "vitest";
import { expectError, settle, useTestApp } from "../helpers/app.js";
import { image } from "../helpers/files.js";
import { createUser, seedFollow, type TestUser } from "../helpers/users.js";

const t = useTestApp();
const { Post, Comment, Notification } = t.db.models;

const seedPost = (owner: TestUser, data: Record<string, unknown> = {}) =>
    Post.create({ userId: owner.id, content: "a post to comment on", ...data });

const comment = (who: TestUser, postId: string, content = "a comment") =>
    t.request.post(`/api/posts/${postId}/comments`).set(who.auth).send({ content });

const reply = (who: TestUser, commentId: string, content = "a reply") =>
    t.request.post(`/api/comments/${commentId}/replies`).set(who.auth).send({ content });

const replyWithImage = (who: TestUser, commentId: string, content = "with image") => {
    const file = image();
    return t.request
        .post(`/api/comments/${commentId}/replies`)
        .set(who.auth)
        .field("content", content)
        .attach("attachment", file.buffer, { filename: file.filename, contentType: file.contentType });
};

const removeComment = (who: TestUser, commentId: string) => t.request.delete(`/api/comments/${commentId}`).set(who.auth);

const postCount = async (postId: string): Promise<number> => (await Post.findById(postId).lean())?.commentsCount ?? -1;
const repliesCount = async (commentId: string): Promise<number> =>
    (await Comment.findById(commentId).lean())?.repliesCount ?? -1;

const notificationsOf = (user: TestUser, filter: Record<string, unknown> = {}) =>
    Notification.find({ recipientId: user.id, ...filter }).lean();

const registerDevice = async (user: TestUser, token: string): Promise<void> => {
    expect((await t.request.post("/api/users/me/devices").set(user.auth).send({ token })).status).toBe(200);
};

const thread = async () => {
    const owner = await createUser();
    const author = await createUser();
    const post = await seedPost(owner);
    const postId = String(post._id);
    const top = await comment(author, postId);
    return { owner, author, post, postId, topId: String(top.body.data._id) };
};

describe("replies: create", () => {
    it("creates a reply under a top-level comment and bumps both counts", async () => {
        const { author, postId, topId } = await thread();
        const me = await createUser();

        const res = await reply(me, topId, "  first reply ");

        expect(res.status).toBe(201);
        expect(res.body.data).toMatchObject({
            postId,
            parentId: topId,
            content: "first reply",
            repliesCount: 0,
            replyTo: null,
            isOwner: true,
        });
        expect(res.body.data.author).toMatchObject({ _id: me.id });
        const stored = await Comment.findById(res.body.data._id).lean();
        expect(String(stored?.parentId)).toBe(topId);
        expect(stored?.replyToUserId).toBeUndefined();
        expect(await repliesCount(topId)).toBe(1);
        expect(await postCount(postId)).toBe(2);
        expect(author.id).not.toBe(me.id);
    });

    it("a reply to a reply attaches to the top-level comment and records who it answers", async () => {
        const { author, postId, topId } = await thread();
        const bob = await createUser();
        const carol = await createUser();
        const first = await reply(bob, topId);

        const res = await reply(carol, first.body.data._id, "answering bob");

        expect(res.status).toBe(201);
        expect(res.body.data.parentId).toBe(topId);
        expect(res.body.data.replyTo).toMatchObject({ _id: bob.id, userName: bob.userName });
        expect(String((await Comment.findById(res.body.data._id).lean())?.replyToUserId)).toBe(bob.id);
        expect(await repliesCount(topId)).toBe(2);
        expect(await repliesCount(first.body.data._id)).toBe(0);
        expect(await postCount(postId)).toBe(3);
        expect(author.id).not.toBe(bob.id);
    });

    it("stores a reply image under the replier's comments folder", async () => {
        const { topId } = await thread();
        const me = await createUser();

        const res = await replyWithImage(me, topId);

        expect(res.status).toBe(201);
        expect(res.body.data.attachment).not.toBeNull();
        const keys = t.fakes.cloud.keys();
        expect(keys).toHaveLength(1);
        expect(keys[0]).toContain(`/users/${me.id}/comments/`);
    });

    it("needs text or an image, and a known, live comment", async () => {
        const { topId } = await thread();
        const me = await createUser();

        expectError(await t.request.post(`/api/comments/${topId}/replies`).set(me.auth).send({}), 400, "EMPTY_COMMENT");
        expectError(await reply(me, "a".repeat(24)), 404, "COMMENT_NOT_FOUND");
        expectError(await reply(me, "not-an-id"), 400, "VALIDATION_ERROR");
        expectError(await t.request.post(`/api/comments/${topId}/replies`).send({ content: "x" }), 401, "NO_TOKEN");
    });

    it("comments off: only the post owner can reply", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const top = await comment(me, String(post._id));
        await Post.updateOne({ _id: post._id }, { $set: { allowsComments: false } });

        expectError(await reply(me, top.body.data._id), 403, "COMMENTS_DISABLED");
        expect((await reply(owner, top.body.data._id)).status).toBe(201);
    });

    it("followers-only post: a non-follower cannot reply", async () => {
        const owner = await createUser();
        const follower = await createUser();
        const stranger = await createUser();
        await seedFollow(follower, owner);
        const post = await seedPost(owner, { visibility: "followers" });
        const top = await comment(follower, String(post._id));

        expectError(await reply(stranger, top.body.data._id), 403, "FOLLOWERS_ONLY_POST");
        expect((await reply(follower, top.body.data._id)).status).toBe(201);
    });

    it("a reply to a deleted comment is a 404 and changes nothing", async () => {
        const { author, postId, topId } = await thread();
        const me = await createUser();
        await removeComment(author, topId);

        expectError(await reply(me, topId), 404, "COMMENT_NOT_FOUND");
        expect(await Comment.countDocuments({ parentId: topId })).toBe(0);
        expect(await postCount(postId)).toBe(0);
    });
});

describe("replies: lists", () => {
    it("the post list shows top-level comments only, with repliesCount", async () => {
        const { postId, topId } = await thread();
        const me = await createUser();
        await reply(me, topId);
        await reply(me, topId);
        await comment(me, postId, "second top-level");

        const res = await t.request.get(`/api/posts/${postId}/comments`);

        expect(res.status).toBe(200);
        expect(res.body.pagination.total).toBe(2);
        expect(res.body.data.every((item: { parentId: unknown }) => item.parentId === null)).toBe(true);
        const byId = new Map(res.body.data.map((item: { _id: string; repliesCount: number }) => [item._id, item.repliesCount]));
        expect(byId.get(topId)).toBe(2);
    });

    it("the replies list is oldest first and paginated", async () => {
        const { topId } = await thread();
        const me = await createUser();
        for (const content of ["one", "two", "three"]) await reply(me, topId, content);

        const first = await t.request.get(`/api/comments/${topId}/replies?page=1&limit=2`);
        const second = await t.request.get(`/api/comments/${topId}/replies?page=2&limit=2`);

        expect(first.status).toBe(200);
        expect(first.body.data.map((item: { content: string }) => item.content)).toEqual(["one", "two"]);
        expect(first.body.pagination).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2, hasNextPage: true });
        expect(second.body.data.map((item: { content: string }) => item.content)).toEqual(["three"]);
        expect(second.body.pagination.hasNextPage).toBe(false);
    });

    it("the replies list rejects a reply id and an unknown id with 404, and bad paging with 400", async () => {
        const { topId } = await thread();
        const me = await createUser();
        const child = await reply(me, topId);

        expectError(await t.request.get(`/api/comments/${child.body.data._id}/replies`), 404, "COMMENT_NOT_FOUND");
        expectError(await t.request.get(`/api/comments/${"a".repeat(24)}/replies`), 404, "COMMENT_NOT_FOUND");
        expectError(await t.request.get(`/api/comments/${topId}/replies?limit=0`), 400, "VALIDATION_ERROR");
    });

    it("the replies list follows the post visibility", async () => {
        const owner = await createUser();
        const follower = await createUser();
        const stranger = await createUser();
        await seedFollow(follower, owner);
        const post = await seedPost(owner, { visibility: "followers" });
        const top = await comment(follower, String(post._id));

        expectError(await t.request.get(`/api/comments/${top.body.data._id}/replies`).set(stranger.auth), 403, "FOLLOWERS_ONLY_POST");
        expect((await t.request.get(`/api/comments/${top.body.data._id}/replies`).set(follower.auth)).status).toBe(200);
    });

    it("GET, PATCH and DELETE by id work for replies", async () => {
        const { postId, topId } = await thread();
        const me = await createUser();
        const child = await reply(me, topId, "before");
        const id = child.body.data._id;

        const got = await t.request.get(`/api/comments/${id}`);
        expect(got.body.data).toMatchObject({ _id: id, parentId: topId, content: "before" });

        const patched = await t.request.patch(`/api/comments/${id}`).set(me.auth).send({ content: "after" });
        expect(patched.status).toBe(200);
        expect(patched.body.data).toMatchObject({ content: "after", isEdited: true, parentId: topId });
        expect(await repliesCount(topId)).toBe(1);
        expect(await postCount(postId)).toBe(2);

        expect((await removeComment(me, id)).status).toBe(200);
        expectError(await t.request.get(`/api/comments/${id}`), 404, "COMMENT_NOT_FOUND");
    });
});

describe("replies: delete", () => {
    it("deleting a reply lowers both counts by one", async () => {
        const { postId, topId } = await thread();
        const me = await createUser();
        const child = await reply(me, topId);
        await reply(me, topId);

        expect((await removeComment(me, child.body.data._id)).status).toBe(200);

        expect(await repliesCount(topId)).toBe(1);
        expect(await postCount(postId)).toBe(2);
        expect((await Comment.findById(child.body.data._id).lean())?.isDeleted).toBe(true);
    });

    it("the post owner can delete a reply, a stranger cannot", async () => {
        const { owner, topId } = await thread();
        const me = await createUser();
        const stranger = await createUser();
        const child = await reply(me, topId);

        expectError(await removeComment(stranger, child.body.data._id), 403, "CANNOT_DELETE_COMMENT");
        expect((await removeComment(owner, child.body.data._id)).status).toBe(200);
    });

    it("deleting a top-level comment with 3 replies drops the post count by 4 and removes every file", async () => {
        const { author, postId, topId } = await thread();
        const me = await createUser();
        const withImage = await replyWithImage(me, topId);
        const nested = await reply(author, withImage.body.data._id);
        const third = await replyWithImage(author, topId);
        expect(t.fakes.cloud.keys()).toHaveLength(2);
        expect(await postCount(postId)).toBe(4);

        expect((await removeComment(author, topId)).status).toBe(200);

        expect(await postCount(postId)).toBe(0);
        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toHaveLength(0));
        for (const id of [topId, withImage.body.data._id, nested.body.data._id, third.body.data._id]) {
            expectError(await t.request.get(`/api/comments/${id}`), 404, "COMMENT_NOT_FOUND");
        }
        expect(await Comment.countDocuments({ postId, isDeleted: false })).toBe(0);
        expectError(await t.request.get(`/api/comments/${topId}/replies`), 404, "COMMENT_NOT_FOUND");
    });

    it("comments created before replies existed are top-level and keep working", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner, { commentsCount: 1 });
        const legacy = await Comment.collection.insertOne({
            postId: post._id,
            userId: new Types.ObjectId(me.id),
            content: "old comment",
            isDeleted: false,
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const id = String(legacy.insertedId);

        const list = await t.request.get(`/api/posts/${post._id}/comments`);
        expect(list.body.data).toHaveLength(1);
        expect(list.body.data[0]).toMatchObject({ _id: id, parentId: null, repliesCount: 0, replyTo: null });

        expect((await reply(owner, id)).status).toBe(201);
        expect(await repliesCount(id)).toBe(1);
        expect((await removeComment(me, id)).status).toBe(200);
        expect(await postCount(String(post._id))).toBe(0);
    });
});

describe("replies: notifications", () => {
    it("a reply to a top-level comment notifies its author only", async () => {
        const { owner, author, topId, postId } = await thread();
        const me = await createUser();
        await registerDevice(author, "author-device-token-000001");
        await registerDevice(owner, "owner-device-token-0000002");
        await settle(100);
        await Notification.deleteMany({});
        t.fakes.push.reset();

        const res = await reply(me, topId, "hello there");

        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        const stored = await Notification.find({}).lean();
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({ type: "REPLY", targetType: "COMMENT" });
        expect(String(stored[0]?.recipientId)).toBe(author.id);
        expect(String(stored[0]?.senderId)).toBe(me.id);
        expect(String(stored[0]?.targetId)).toBe(res.body.data._id);
        expect(String(stored[0]?.postId)).toBe(postId);
        expect(t.fakes.push.sent[0]?.tokens).toEqual(["author-device-token-000001"]);
        expect(t.fakes.push.sent[0]?.message.data).toMatchObject({ type: "REPLY", postId });
        expect(await notificationsOf(owner)).toHaveLength(0);
    });

    it("when the post owner is the replied-to author they get one REPLY", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const top = await comment(owner, String(post._id));

        await reply(me, top.body.data._id);

        await vi.waitFor(async () => expect(await notificationsOf(owner)).toHaveLength(1));
        await settle();
        const stored = await notificationsOf(owner);
        expect(stored).toHaveLength(1);
        expect(stored[0]?.type).toBe("REPLY");
    });

    it("a reply to a reply notifies that reply's author, and neither the top-level author nor the post owner", async () => {
        const { owner, author, topId } = await thread();
        const bob = await createUser();
        const carol = await createUser();
        const first = await reply(bob, topId);
        await vi.waitFor(async () => expect(await Notification.countDocuments({ type: NotificationType.REPLY })).toBe(1));
        await Notification.deleteMany({});

        await reply(carol, first.body.data._id);

        await vi.waitFor(async () => expect(await notificationsOf(bob, { type: "REPLY" })).toHaveLength(1));
        await settle();
        expect(await Notification.countDocuments({})).toBe(1);
        expect(await notificationsOf(author)).toHaveLength(0);
        expect(await notificationsOf(owner)).toHaveLength(0);
    });

    it("a third user replying under a thread does not notify a post owner who is not the replied-to author", async () => {
        const { owner, author, topId } = await thread();
        const bob = await createUser();
        await reply(bob, topId);
        await vi.waitFor(async () => expect(await notificationsOf(author, { type: "REPLY" })).toHaveLength(1));
        await Notification.deleteMany({});

        const carol = await createUser();
        await reply(carol, topId);

        await vi.waitFor(async () => expect(await notificationsOf(author, { type: "REPLY" })).toHaveLength(1));
        await settle();
        expect(await notificationsOf(owner)).toHaveLength(0);
        expect(await Notification.countDocuments({ type: NotificationType.COMMENT })).toBe(0);
    });

    it("a self-reply sends nothing", async () => {
        const { author, topId } = await thread();
        await vi.waitFor(async () => expect(await Notification.countDocuments({})).toBe(1));
        await Notification.deleteMany({});
        await registerDevice(author, "author-device-token-000009");

        expect((await reply(author, topId)).status).toBe(201);

        await settle(150);
        expect(await Notification.countDocuments({})).toBe(0);
        expect(t.fakes.push.sent).toHaveLength(0);
    });

    it("a top-level comment still sends COMMENT to the post owner", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);

        await comment(me, String(post._id));

        await vi.waitFor(async () => expect(await notificationsOf(owner, { type: "COMMENT" })).toHaveLength(1));
    });

    it("deleting a reply removes its notification", async () => {
        const { topId } = await thread();
        const me = await createUser();
        const child = await reply(me, topId);
        await vi.waitFor(async () => expect(await Notification.countDocuments({ type: NotificationType.REPLY })).toBe(1));

        await removeComment(me, child.body.data._id);

        expect(await Notification.countDocuments({ type: NotificationType.REPLY })).toBe(0);
    });

    it("deleting a top-level comment removes its COMMENT notification and every reply's REPLY", async () => {
        const { author, topId } = await thread();
        const bob = await createUser();
        const carol = await createUser();
        const first = await reply(bob, topId);
        await reply(carol, first.body.data._id);
        await vi.waitFor(async () => expect(await Notification.countDocuments({})).toBe(3));

        await removeComment(author, topId);

        expect(await Notification.countDocuments({})).toBe(0);
    });

    it("deleting a post removes its COMMENT and REPLY notifications, and only that post's", async () => {
        const { owner, author, postId, topId } = await thread();
        const bob = await createUser();
        await reply(bob, topId);
        const other = await seedPost(owner);
        await comment(author, String(other._id));
        await vi.waitFor(async () => expect(await Notification.countDocuments({})).toBe(3));

        expect((await t.request.delete(`/api/posts/${postId}`).set(owner.auth)).status).toBe(200);

        const remaining = await Notification.find({}).lean();
        expect(remaining).toHaveLength(1);
        expect(String(remaining[0]?.postId)).toBe(String(other._id));
    });
});

describe("replies: races", () => {
    it("concurrent replies are all counted", async () => {
        const { postId, topId } = await thread();
        const users = await Promise.all(Array.from({ length: 8 }, () => createUser()));

        const results = await Promise.all(users.map((user) => reply(user, topId)));

        expect(results.map((res) => res.status)).toEqual(users.map(() => 201));
        expect(await repliesCount(topId)).toBe(8);
        expect(await postCount(postId)).toBe(9);
        expect(await Comment.countDocuments({ parentId: topId, isDeleted: false })).toBe(8);
    });

    it("a reply racing the deletion of its parent never leaves an orphan, and the counts agree", async () => {
        for (let round = 0; round < 5; round += 1) {
            const { author, postId, topId } = await thread();
            const me = await createUser();

            const [replied, deleted] = await Promise.all([replyWithImage(me, topId), removeComment(author, topId)]);

            expect(deleted.status).toBe(200);
            expect([201, 404]).toContain(replied.status);
            expect(await Comment.countDocuments({ postId, isDeleted: false })).toBe(0);
            expect(await postCount(postId)).toBe(0);
            expect(await repliesCount(topId)).toBe(0);
            await vi.waitFor(() => expect(t.fakes.cloud.keys()).toHaveLength(0));
        }
    });
});
