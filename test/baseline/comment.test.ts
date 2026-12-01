import { describe, expect, it, vi } from "vitest";
import { FollowStatus } from "../../src/modules/user/enum/enum.js";
import { expectError, settle, useTestApp } from "../helpers/app.js";
import { fakeImage, image } from "../helpers/files.js";
import { createUser, seedFollow, type TestUser } from "../helpers/users.js";

const t = useTestApp();
const { Post, Comment, User } = t.db.models;

type Upload = { buffer: Buffer; filename: string; contentType: string };

const commentFolder = (user: TestUser): string => `social-app/users/${user.id}/comments/`;

const seedPost = (owner: TestUser, data: Record<string, unknown> = {}) =>
    Post.create({ userId: owner.id, content: "a post to comment on", ...data });

const addComment = (user: TestUser, postId: string, body: Record<string, unknown> = { content: "a comment" }) =>
    t.request.post(`/api/posts/${postId}/comments`).set(user.auth).send(body);

const addCommentWithImage = (user: TestUser, postId: string, content = "with image", file: Upload = image()) =>
    t.request
        .post(`/api/posts/${postId}/comments`)
        .set(user.auth)
        .field("content", content)
        .attach("attachment", file.buffer, { filename: file.filename, contentType: file.contentType });

const editComment = (user: TestUser, commentId: string) => t.request.patch(`/api/comments/${commentId}`).set(user.auth);

const commentsCount = async (postId: string): Promise<number> => (await Post.findById(postId).lean())?.commentsCount ?? -1;

const registerDevice = async (user: TestUser, token: string): Promise<void> => {
    const res = await t.request.post("/api/users/me/devices").set(user.auth).send({ token });
    expect(res.status).toBe(200);
};

const OWNER_TOKEN = "owner-device-token-0000000001";

describe("comments: create", () => {
    it("creates a comment, returns its view and increments the post's comment count", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);

        const res = await addComment(me, String(post._id), { content: "  nice one  " });

        expect(res.status).toBe(201);
        expect(res.body.data).toMatchObject({
            postId: String(post._id),
            content: "nice one",
            attachment: null,
            isOwner: true,
            canDelete: true,
            isEdited: false,
            editedAt: null,
        });
        expect(res.body.data.author).toMatchObject({ _id: me.id, userName: me.userName });
        const stored = await Comment.findById(res.body.data._id).lean();
        expect(String(stored?.userId)).toBe(me.id);
        expect(String(stored?.postId)).toBe(String(post._id));
        expect(stored?.content).toBe("nice one");
        expect(stored?.isDeleted).toBe(false);
        expect(await commentsCount(String(post._id))).toBe(1);

        await addComment(owner, String(post._id));
        expect(await commentsCount(String(post._id))).toBe(2);
    });

    it("notifies the post owner by push, and never the commenter or others", async () => {
        const owner = await createUser();
        const me = await createUser();
        const bystander = await createUser();
        await registerDevice(owner, OWNER_TOKEN);
        await registerDevice(bystander, "bystander-device-token-000001");
        const post = await seedPost(owner);

        const res = await addComment(me, String(post._id), { content: "Great post!" });

        expect(res.status).toBe(201);
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        expect(t.fakes.push.sent[0]).toEqual({
            tokens: [OWNER_TOKEN],
            message: {
                title: "New comment",
                body: `${me.userName} commented on your post: Great post!`,
                data: {
                    notificationId: expect.any(String),
                    type: "COMMENT",
                    targetType: "COMMENT",
                    targetId: res.body.data._id,
                    postId: String(post._id),
                },
            },
        });
    });

    it("shortens long comments in the push preview and omits the text for image-only comments", async () => {
        const owner = await createUser();
        const me = await createUser();
        await registerDevice(owner, OWNER_TOKEN);
        const post = await seedPost(owner);

        await addComment(me, String(post._id), { content: "x".repeat(200) });
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(1));
        expect(t.fakes.push.sent[0]?.message.body).toBe(`${me.userName} commented on your post: ${"x".repeat(79)}…`);

        await addCommentWithImage(me, String(post._id), "");
        await vi.waitFor(() => expect(t.fakes.push.sent).toHaveLength(2));
        expect(t.fakes.push.sent[1]?.message.body).toBe(`${me.userName} commented on your post`);
    });

    it("sends no push when the post owner comments on their own post", async () => {
        const owner = await createUser();
        await registerDevice(owner, OWNER_TOKEN);
        const post = await seedPost(owner);

        const res = await addComment(owner, String(post._id));

        expect(res.status).toBe(201);
        await settle(150);
        expect(t.fakes.push.sent).toHaveLength(0);
        expect(await commentsCount(String(post._id))).toBe(1);
    });

    it("still succeeds when the push provider throws", async () => {
        const owner = await createUser();
        const me = await createUser();
        await registerDevice(owner, OWNER_TOKEN);
        const post = await seedPost(owner);
        t.fakes.push.failNext();

        const res = await addComment(me, String(post._id));

        expect(res.status).toBe(201);
        await settle(150);
        expect(await Comment.countDocuments({ postId: post._id })).toBe(1);
        expect(await commentsCount(String(post._id))).toBe(1);
    });

    it("removes device tokens that the push provider reports as invalid", async () => {
        const owner = await createUser();
        const me = await createUser();
        await registerDevice(owner, OWNER_TOKEN);
        await registerDevice(owner, "owner-device-token-0000000002");
        const post = await seedPost(owner);
        t.fakes.push.rejectToken(OWNER_TOKEN);

        await addComment(me, String(post._id));

        await vi.waitFor(async () =>
            expect((await User.findById(owner.id).select("+fcmTokens").lean())?.fcmTokens).toEqual([
                "owner-device-token-0000000002",
            ])
        );
    });

    it("stores an attached image in S3 and returns its signed URL", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const file = image();

        const res = await addCommentWithImage(me, String(post._id), "look", file);

        expect(res.status).toBe(201);
        const stored = await Comment.findById(res.body.data._id).lean();
        const key = stored?.attachment?.key ?? "";
        expect(key.startsWith(commentFolder(me))).toBe(true);
        expect(stored?.attachment).toMatchObject({ type: "image", mimeType: "image/png", size: file.buffer.length });
        expect(t.fakes.cloud.keys()).toEqual([key]);
        expect(t.fakes.cloud.get(key)?.body.equals(file.buffer)).toBe(true);
        expect(new URL(res.body.data.attachment.url).pathname).toBe(`/download/${key}`);
    });

    it.each([
        ["an empty body", {}],
        ["whitespace only", { content: "   " }],
    ])("needs text or an image: %s -> 400 EMPTY_COMMENT", async (_label, body) => {
        const owner = await createUser();
        const post = await seedPost(owner);

        expectError(await addComment(owner, String(post._id), body), 400, "EMPTY_COMMENT");
        expect(await Comment.countDocuments({})).toBe(0);
        expect(await commentsCount(String(post._id))).toBe(0);
    });

    it("validates the body and the post id", async () => {
        const owner = await createUser();
        const post = await seedPost(owner);

        expectError(await addComment(owner, String(post._id), { content: "x".repeat(1001) }), 400, "VALIDATION_ERROR");
        expectError(await addComment(owner, String(post._id), { content: "x", userId: owner.id }), 400, "VALIDATION_ERROR");
        expectError(await addComment(owner, "not-an-id"), 400, "VALIDATION_ERROR");
        expect(await Comment.countDocuments({})).toBe(0);
    });

    it("rejects a fake image and unsupported types with 415 and stores nothing", async () => {
        const owner = await createUser();
        const post = await seedPost(owner);

        expectError(await addCommentWithImage(owner, String(post._id), "x", fakeImage()), 415, "INVALID_FILE_CONTENT");
        expectError(
            await addCommentWithImage(owner, String(post._id), "x", {
                buffer: Buffer.from("hi"),
                filename: "a.txt",
                contentType: "text/plain",
            }),
            415,
            "UNSUPPORTED_FILE_TYPE"
        );

        expect(t.fakes.cloud.keys()).toHaveLength(0);
        expect(await Comment.countDocuments({})).toBe(0);
        expect(await commentsCount(String(post._id))).toBe(0);
    });

    it("deletes the uploaded image when saving the comment fails", async () => {
        const owner = await createUser();
        const post = await seedPost(owner);
        vi.spyOn(Comment, "create").mockRejectedValueOnce(new Error("database is down") as never);

        const res = await addCommentWithImage(owner, String(post._id));

        expect(res.status).toBe(500);
        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toHaveLength(0));
        expect(await Comment.countDocuments({})).toBe(0);
        expect(await commentsCount(String(post._id))).toBe(0);
    });

    it("when comments are off only the post owner can comment", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner, { allowsComments: false });

        expectError(await addComment(me, String(post._id)), 403, "COMMENTS_DISABLED");
        expect(await Comment.countDocuments({})).toBe(0);
        expect(await commentsCount(String(post._id))).toBe(0);

        expect((await addComment(owner, String(post._id))).status).toBe(201);
        expect(await commentsCount(String(post._id))).toBe(1);
    });

    it("follows the post's visibility: hidden posts 404, followers-only posts 403 for non-followers", async () => {
        const owner = await createUser();
        const follower = await createUser();
        const pending = await createUser();
        const stranger = await createUser();
        await seedFollow(follower, owner);
        await seedFollow(pending, owner, { status: FollowStatus.PENDING });
        const hidden = await seedPost(owner, { visibility: "only_me" });
        const followersOnly = await seedPost(owner, { visibility: "followers" });
        const deleted = await seedPost(owner, { isDeleted: true });

        expectError(await addComment(stranger, String(hidden._id)), 404, "POST_NOT_FOUND");
        expectError(await addComment(follower, String(hidden._id)), 404, "POST_NOT_FOUND");
        expectError(await addComment(stranger, String(followersOnly._id)), 403, "FOLLOWERS_ONLY_POST");
        expectError(await addComment(pending, String(followersOnly._id)), 403, "FOLLOWERS_ONLY_POST");
        expectError(await addComment(stranger, String(deleted._id)), 404, "POST_NOT_FOUND");
        expectError(await addComment(stranger, "a".repeat(24)), 404, "POST_NOT_FOUND");
        expectError(await t.request.post(`/api/posts/${followersOnly._id}/comments`).send({ content: "x" }), 401, "NO_TOKEN");
        expect(await Comment.countDocuments({})).toBe(0);

        expect((await addComment(follower, String(followersOnly._id))).status).toBe(201);
        expect(await commentsCount(String(followersOnly._id))).toBe(1);
    });
});

describe("comments: list and read", () => {
    const seedComments = async () => {
        const owner = await createUser();
        const alice = await createUser({ userName: "alice.c" });
        const bob = await createUser({ userName: "bob.c" });
        const post = await seedPost(owner);
        const first = await Comment.create({ postId: post._id, userId: alice.id, content: "first", createdAt: new Date("2024-01-01") });
        const second = await Comment.create({ postId: post._id, userId: bob.id, content: "second", createdAt: new Date("2024-02-01") });
        const third = await Comment.create({ postId: post._id, userId: alice.id, content: "third", createdAt: new Date("2024-03-01") });
        await Comment.create({ postId: post._id, userId: bob.id, content: "gone", isDeleted: true, createdAt: new Date("2024-04-01") });
        return { owner, alice, bob, post, first, second, third };
    };

    it("lists the post's live comments newest first with author snippets and pagination", async () => {
        const { alice, post } = await seedComments();

        const res = await t.request.get(`/api/posts/${post._id}/comments`);

        expect(res.status).toBe(200);
        expect(res.body.data.map((item: { content: string }) => item.content)).toEqual(["third", "second", "first"]);
        expect(res.body.data[0].author).toMatchObject({ _id: alice.id, userName: "alice.c", isPrivate: false });
        expect(res.body.pagination).toMatchObject({ page: 1, limit: 20, total: 3, totalPages: 1, hasNextPage: false });
    });

    it("supports oldest-first sorting and paging", async () => {
        const { post } = await seedComments();

        const oldest = await t.request.get(`/api/posts/${post._id}/comments?sort=oldest`);
        const page2 = await t.request.get(`/api/posts/${post._id}/comments?limit=2&page=2`);

        expect(oldest.body.data.map((item: { content: string }) => item.content)).toEqual(["first", "second", "third"]);
        expect(page2.body.data.map((item: { content: string }) => item.content)).toEqual(["first"]);
        expect(page2.body.pagination).toMatchObject({ page: 2, limit: 2, total: 3, totalPages: 2, hasNextPage: false });
        expectError(await t.request.get(`/api/posts/${post._id}/comments?sort=random`), 400, "VALIDATION_ERROR");
        expectError(await t.request.get(`/api/posts/${post._id}/comments?limit=51`), 400, "VALIDATION_ERROR");
    });

    it("tells each viewer which comments they own and can delete", async () => {
        const { owner, alice, bob, post } = await seedComments();
        const flags = async (viewer?: { auth: { Authorization: string } }) => {
            const req = t.request.get(`/api/posts/${post._id}/comments?sort=oldest`);
            const res = await (viewer ? req.set(viewer.auth) : req);
            return res.body.data.map((item: { isOwner: boolean; canDelete: boolean }) => [item.isOwner, item.canDelete]);
        };

        expect(await flags(alice)).toEqual([[true, true], [false, false], [true, true]]);
        expect(await flags(bob)).toEqual([[false, false], [true, true], [false, false]]);
        expect(await flags(owner)).toEqual([[false, true], [false, true], [false, true]]);
        expect(await flags()).toEqual([[false, false], [false, false], [false, false]]);
    });

    it("hides the comments of posts the viewer can't see", async () => {
        const owner = await createUser();
        const stranger = await createUser();
        const hidden = await seedPost(owner, { visibility: "only_me" });
        const followersOnly = await seedPost(owner, { visibility: "followers" });
        await Comment.create({ postId: hidden._id, userId: owner.id, content: "secret" });
        await Comment.create({ postId: followersOnly._id, userId: owner.id, content: "members only" });

        expectError(await t.request.get(`/api/posts/${hidden._id}/comments`).set(stranger.auth), 404, "POST_NOT_FOUND");
        expectError(await t.request.get(`/api/posts/${followersOnly._id}/comments`).set(stranger.auth), 403, "FOLLOWERS_ONLY_POST");
        expectError(await t.request.get(`/api/posts/${followersOnly._id}/comments`), 403, "FOLLOWERS_ONLY_POST");
        expect((await t.request.get(`/api/posts/${hidden._id}/comments`).set(owner.auth)).status).toBe(200);
    });

    it("returns one comment by id and 404 for deleted or unknown ones", async () => {
        const { alice, post, first } = await seedComments();
        const deleted = await Comment.create({ postId: post._id, userId: alice.id, content: "deleted", isDeleted: true });

        const res = await t.request.get(`/api/comments/${first._id}`).set(alice.auth);

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ _id: String(first._id), content: "first", isOwner: true });
        expectError(await t.request.get(`/api/comments/${deleted._id}`), 404, "COMMENT_NOT_FOUND");
        expectError(await t.request.get(`/api/comments/${"a".repeat(24)}`), 404, "COMMENT_NOT_FOUND");
        expectError(await t.request.get("/api/comments/not-an-id"), 400, "VALIDATION_ERROR");
    });

    it("hides a single comment when its post is hidden from the viewer", async () => {
        const owner = await createUser();
        const stranger = await createUser();
        const hidden = await seedPost(owner, { visibility: "only_me" });
        const followersOnly = await seedPost(owner, { visibility: "followers" });
        const hiddenComment = await Comment.create({ postId: hidden._id, userId: owner.id, content: "secret" });
        const memberComment = await Comment.create({ postId: followersOnly._id, userId: owner.id, content: "members" });

        expectError(await t.request.get(`/api/comments/${hiddenComment._id}`).set(stranger.auth), 404, "POST_NOT_FOUND");
        expectError(await t.request.get(`/api/comments/${memberComment._id}`).set(stranger.auth), 403, "FOLLOWERS_ONLY_POST");
    });
});

describe("comments: edit", () => {
    it("lets the author change the text and marks the comment as edited", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const created = await addComment(me, String(post._id), { content: "before" });

        const res = await editComment(me, created.body.data._id).send({ content: "after" });

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ content: "after", isEdited: true });
        const stored = await Comment.findById(created.body.data._id).lean();
        expect(stored?.content).toBe("after");
        expect(stored?.editedAt).toBeInstanceOf(Date);
        expect(await commentsCount(String(post._id))).toBe(1);
    });

    it("replaces the image and deletes the old one from S3", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const created = await addCommentWithImage(me, String(post._id), "pic");
        const oldKey = (await Comment.findById(created.body.data._id).lean())?.attachment?.key ?? "";
        const replacement = image("new.png");

        const res = await editComment(me, created.body.data._id).attach("attachment", replacement.buffer, {
            filename: "new.png",
            contentType: "image/png",
        });

        expect(res.status).toBe(200);
        expect(res.body.data.isEdited).toBe(true);
        const newKey = (await Comment.findById(created.body.data._id).lean())?.attachment?.key ?? "";
        expect(newKey).not.toBe(oldKey);
        expect(newKey.startsWith(commentFolder(me))).toBe(true);
        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toEqual([newKey]));
        expect(t.fakes.cloud.get(newKey)?.body.equals(replacement.buffer)).toBe(true);
    });

    it("removes the image when asked, as long as text remains", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const created = await addCommentWithImage(me, String(post._id), "keep this text");

        const res = await editComment(me, created.body.data._id).send({ removeAttachment: true });

        expect(res.status).toBe(200);
        expect(res.body.data.attachment).toBeNull();
        expect((await Comment.findById(created.body.data._id).lean())?.attachment).toBeUndefined();
        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toHaveLength(0));
    });

    it("refuses to leave a comment with neither text nor image", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const created = await addCommentWithImage(me, String(post._id), "");

        const res = await editComment(me, created.body.data._id).send({ removeAttachment: true });

        expectError(res, 400, "EMPTY_COMMENT");
        await settle(100);
        expect((await Comment.findById(created.body.data._id).lean())?.attachment).toBeDefined();
        expect(t.fakes.cloud.keys()).toHaveLength(1);
    });

    it("rejects a fake replacement image and keeps the old one", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const created = await addCommentWithImage(me, String(post._id), "pic");
        const key = (await Comment.findById(created.body.data._id).lean())?.attachment?.key ?? "";

        const res = await editComment(me, created.body.data._id).attach("attachment", fakeImage().buffer, {
            filename: "x.png",
            contentType: "image/png",
        });

        expectError(res, 415, "INVALID_FILE_CONTENT");
        await settle(100);
        expect((await Comment.findById(created.body.data._id).lean())?.attachment?.key).toBe(key);
        expect(t.fakes.cloud.keys()).toEqual([key]);
    });

    it("only the author can edit, not even the post owner: 403 and nothing changes", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const created = await addComment(me, String(post._id), { content: "mine" });

        expectError(await editComment(owner, created.body.data._id).send({ content: "owner edit" }), 403, "NOT_COMMENT_OWNER");
        const stranger = await createUser();
        expectError(await editComment(stranger, created.body.data._id).send({ content: "stranger edit" }), 403, "NOT_COMMENT_OWNER");

        const stored = await Comment.findById(created.body.data._id).lean();
        expect(stored?.content).toBe("mine");
        expect(stored?.editedAt).toBeUndefined();
    });

    it("validates the request and handles missing comments", async () => {
        const owner = await createUser();
        const post = await seedPost(owner);
        const created = await addComment(owner, String(post._id), { content: "text" });
        const deleted = await Comment.create({ postId: post._id, userId: owner.id, content: "x", isDeleted: true });

        expectError(await editComment(owner, created.body.data._id).send({}), 400, "NOTHING_TO_UPDATE");
        expectError(await editComment(owner, created.body.data._id).send({ content: "" }), 400, "EMPTY_COMMENT");
        expectError(await editComment(owner, created.body.data._id).send({ content: "x".repeat(1001) }), 400, "VALIDATION_ERROR");
        expectError(await editComment(owner, created.body.data._id).send({ userId: owner.id }), 400, "VALIDATION_ERROR");
        expectError(await editComment(owner, String(deleted._id)).send({ content: "x" }), 404, "COMMENT_NOT_FOUND");
        expectError(await editComment(owner, "a".repeat(24)).send({ content: "x" }), 404, "COMMENT_NOT_FOUND");
        expectError(await t.request.patch(`/api/comments/${created.body.data._id}`).send({ content: "x" }), 401, "NO_TOKEN");
        expect((await Comment.findById(created.body.data._id).lean())?.content).toBe("text");
    });
});

describe("comments: delete", () => {
    it("the author deletes their comment: soft delete, count decrement and S3 cleanup", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const created = await addCommentWithImage(me, String(post._id), "bye");
        await addComment(me, String(post._id));
        expect(await commentsCount(String(post._id))).toBe(2);

        const res = await t.request.delete(`/api/comments/${created.body.data._id}`).set(me.auth);

        expect(res.status).toBe(200);
        const stored = await Comment.findById(created.body.data._id).lean();
        expect(stored?.isDeleted).toBe(true);
        expect(stored?.deletedAt).toBeInstanceOf(Date);
        expect(stored?.attachment).toBeUndefined();
        expect(await commentsCount(String(post._id))).toBe(1);
        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toHaveLength(0));

        const list = await t.request.get(`/api/posts/${post._id}/comments`);
        expect(list.body.pagination.total).toBe(1);
        expectError(await t.request.get(`/api/comments/${created.body.data._id}`), 404, "COMMENT_NOT_FOUND");
    });

    it("the post owner can delete anyone's comment on their post", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const created = await addComment(me, String(post._id));

        const res = await t.request.delete(`/api/comments/${created.body.data._id}`).set(owner.auth);

        expect(res.status).toBe(200);
        expect((await Comment.findById(created.body.data._id).lean())?.isDeleted).toBe(true);
        expect(await commentsCount(String(post._id))).toBe(0);
    });

    it("a third user can't delete it: 403, comment, count and files stay", async () => {
        const owner = await createUser();
        const me = await createUser();
        const stranger = await createUser();
        const post = await seedPost(owner);
        const created = await addCommentWithImage(me, String(post._id));

        const res = await t.request.delete(`/api/comments/${created.body.data._id}`).set(stranger.auth);

        expectError(res, 403, "CANNOT_DELETE_COMMENT");
        await settle(100);
        expect((await Comment.findById(created.body.data._id).lean())?.isDeleted).toBe(false);
        expect(await commentsCount(String(post._id))).toBe(1);
        expect(t.fakes.cloud.keys()).toHaveLength(1);
    });

    it("deleting twice only decrements the count once", async () => {
        const owner = await createUser();
        const me = await createUser();
        const post = await seedPost(owner);
        const created = await addComment(me, String(post._id));
        await addComment(me, String(post._id));

        expect((await t.request.delete(`/api/comments/${created.body.data._id}`).set(me.auth)).status).toBe(200);
        expectError(await t.request.delete(`/api/comments/${created.body.data._id}`).set(me.auth), 404, "COMMENT_NOT_FOUND");

        expect(await commentsCount(String(post._id))).toBe(1);
    });

    it("never lets the comment count go below zero", async () => {
        const owner = await createUser();
        const post = await seedPost(owner);
        const comment = await Comment.create({ postId: post._id, userId: owner.id, content: "orphan counter" });
        expect(await commentsCount(String(post._id))).toBe(0);

        const res = await t.request.delete(`/api/comments/${comment._id}`).set(owner.auth);

        expect(res.status).toBe(200);
        expect(await commentsCount(String(post._id))).toBe(0);
    });

    it("answers 404 for unknown comments or comments of a deleted post, 401 without a token, 400 for a bad id", async () => {
        const owner = await createUser();
        const post = await seedPost(owner, { isDeleted: true });
        const comment = await Comment.create({ postId: post._id, userId: owner.id, content: "x" });

        expectError(await t.request.delete(`/api/comments/${"a".repeat(24)}`).set(owner.auth), 404, "COMMENT_NOT_FOUND");
        expectError(await t.request.delete(`/api/comments/${comment._id}`).set(owner.auth), 404, "COMMENT_NOT_FOUND");
        expectError(await t.request.delete(`/api/comments/${comment._id}`), 401, "NO_TOKEN");
        expectError(await t.request.delete("/api/comments/not-an-id").set(owner.auth), 400, "VALIDATION_ERROR");
        expect((await Comment.findById(comment._id).lean())?.isDeleted).toBe(false);
    });
});
