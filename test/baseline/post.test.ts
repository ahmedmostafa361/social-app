import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FollowStatus } from "../../src/modules/user/enum/enum.js";
import { expectError, settle, useTestApp } from "../helpers/app.js";
import { fakeImage, image, png, video } from "../helpers/files.js";
import { createUser, seedFollow, type TestUser } from "../helpers/users.js";

const t = useTestApp();
const { Post, Comment } = t.db.models;

type Upload = { buffer: Buffer; filename: string; contentType: string };

const UPLOAD_DIR = path.join(os.tmpdir(), "social-app-uploads");

const postFolder = (user: TestUser): string => `social-app/users/${user.id}/posts/`;
const commentFolder = (user: TestUser): string => `social-app/users/${user.id}/comments/`;

const submit = (user: TestUser, fields: Record<string, unknown> = {}, files: Upload[] = [], field = "attachments") => {
    const req = t.request.post("/api/posts").set(user.auth);
    for (const [key, value] of Object.entries(fields)) req.field(key, String(value));
    for (const file of files) req.attach(field, file.buffer, { filename: file.filename, contentType: file.contentType });
    return req;
};

const createPost = async (user: TestUser, fields: Record<string, unknown> = {}, files: Upload[] = []) => {
    const res = await submit(user, fields, files);
    expect(res.status).toBe(201);
    return res.body.data as { _id: string; attachments: { _id: string }[] };
};

const patch = (user: TestUser, postId: string, fields: Record<string, unknown> = {}, files: Upload[] = []) => {
    const req = t.request.patch(`/api/posts/${postId}`).set(user.auth);
    for (const [key, value] of Object.entries(fields)) req.field(key, typeof value === "string" ? value : JSON.stringify(value));
    for (const file of files) req.attach("attachments", file.buffer, { filename: file.filename, contentType: file.contentType });
    return req;
};

const seedPost = (owner: TestUser, data: Record<string, unknown> = {}) =>
    Post.create({ userId: owner.id, content: "seeded post", ...data });

describe("posts: create", () => {
    it("creates a text post and returns its view", async () => {
        const me = await createUser();

        const res = await t.request.post("/api/posts").set(me.auth).send({ content: "  hello world  " });

        expect(res.status).toBe(201);
        expect(res.body.data).toMatchObject({
            content: "hello world",
            attachments: [],
            visibility: "public",
            allowsComments: true,
            commentsCount: 0,
            reactionsCount: 0,
            isOwner: true,
            isEdited: false,
            editedAt: null,
        });
        expect(res.body.data.author).toMatchObject({ _id: me.id, userName: me.userName });
        const stored = await Post.findById(res.body.data._id).lean();
        expect(String(stored?.userId)).toBe(me.id);
        expect(stored?.content).toBe("hello world");
        expect(stored?.isDeleted).toBe(false);
        expect(stored?.visibility).toBe("public");
    });

    it("stores images and videos in S3 under the user's posts folder and returns signed URLs", async () => {
        const me = await createUser();
        const photo = image("photo.png");
        const clip = video("clip.mp4");

        const res = await submit(me, { content: "with media", visibility: "followers", allowsComments: "false" }, [photo, clip]);

        expect(res.status).toBe(201);
        expect(res.body.data.visibility).toBe("followers");
        expect(res.body.data.allowsComments).toBe(false);
        const stored = await Post.findById(res.body.data._id).lean();
        expect(stored?.allowsComments).toBe(false);
        expect(stored?.attachments).toHaveLength(2);
        const keys = (stored?.attachments ?? []).map((item) => item.key);
        for (const key of keys) expect(key.startsWith(postFolder(me))).toBe(true);
        expect(t.fakes.cloud.keys()).toEqual([...keys].sort());
        expect(t.fakes.cloud.get(keys[0] ?? "")?.body.equals(photo.buffer)).toBe(true);
        expect(t.fakes.cloud.get(keys[1] ?? "")?.body.equals(clip.buffer)).toBe(true);
        expect((stored?.attachments ?? []).map((item) => [item.type, item.mimeType, item.size])).toEqual([
            ["image", "image/png", photo.buffer.length],
            ["video", "video/mp4", clip.buffer.length],
        ]);

        const views = res.body.data.attachments as { url: string; type: string }[];
        expect(views.map((view) => view.type)).toEqual(["image", "video"]);
        views.forEach((view, index) => {
            expect(new URL(view.url).pathname).toBe(`/download/${keys[index]}`);
            expect(new URL(view.url).searchParams.get("expires")).toBe("7200");
        });
        expect(JSON.stringify(res.body)).not.toContain('"key"');
    });

    it("allows a post with only attachments", async () => {
        const me = await createUser();
        const res = await submit(me, {}, [image()]);
        expect(res.status).toBe(201);
        expect(res.body.data.content).toBe("");
    });

    it.each([
        ["an empty body", {}],
        ["only whitespace", { content: "   " }],
    ])("needs content or a file: %s -> 400 EMPTY_POST", async (_label, body) => {
        const me = await createUser();
        expectError(await t.request.post("/api/posts").set(me.auth).send(body), 400, "EMPTY_POST");
        expect(await Post.countDocuments({})).toBe(0);
    });

    it.each([
        ["content over 2000 characters", { content: "x".repeat(2001) }],
        ["an unknown visibility", { content: "x", visibility: "friends" }],
        ["an unknown field", { content: "x", userId: "a".repeat(24) }],
        ["a counter field", { content: "x", commentsCount: 50 }],
        ["a non-boolean allowsComments", { content: "x", allowsComments: "maybe" }],
    ])("rejects %s with 400", async (_label, body) => {
        const me = await createUser();
        expectError(await t.request.post("/api/posts").set(me.auth).send(body), 400, "VALIDATION_ERROR");
        expect(await Post.countDocuments({})).toBe(0);
    });

    it("rejects a file whose bytes aren't an image or video with 415 and stores nothing", async () => {
        const me = await createUser();

        const res = await submit(me, { content: "x" }, [image(), fakeImage()]);

        expectError(res, 415, "INVALID_FILE_CONTENT");
        expect(t.fakes.cloud.keys()).toHaveLength(0);
        expect(await Post.countDocuments({})).toBe(0);
    });

    it("rejects unsupported mime types and more than 4 files with 400/415 and stores nothing", async () => {
        const me = await createUser();

        const text = await submit(me, { content: "x" }, [{ buffer: Buffer.from("hi"), filename: "a.txt", contentType: "text/plain" }]);
        expectError(text, 415, "UNSUPPORTED_FILE_TYPE");

        const five = await submit(me, { content: "x" }, [image(), image(), image(), image(), image()]);
        expectError(five, 400, "INVALID_FILE_FIELD");

        const wrongField = await submit(me, { content: "x" }, [image()], "files");
        expectError(wrongField, 400, "INVALID_FILE_FIELD");

        expect(t.fakes.cloud.keys()).toHaveLength(0);
        expect(await Post.countDocuments({})).toBe(0);
    });

    it("removes the temporary upload files after the response", async () => {
        const me = await createUser();
        const before = fs.readdirSync(UPLOAD_DIR).length;

        await submit(me, { content: "x" }, [image(), image()]);
        await submit(me, { content: "x" }, [fakeImage()]);
        await settle(150);

        expect(fs.readdirSync(UPLOAD_DIR).length).toBe(before);
    });

    it("rolls back the files already uploaded when a later upload fails", async () => {
        const me = await createUser();
        t.fakes.cloud.failUploadNumber(2);

        const res = await submit(me, { content: "x" }, [image(), image()]);

        expectError(res, 503, "UPLOAD_FAILED");
        expect(t.fakes.cloud.keys()).toHaveLength(0);
        expect(await Post.countDocuments({})).toBe(0);
    });

    it("deletes the uploaded files when saving the post fails", async () => {
        const me = await createUser();
        vi.spyOn(Post, "create").mockRejectedValueOnce(new Error("database is down") as never);

        const res = await submit(me, { content: "x" }, [image()]);

        expect(res.status).toBe(500);
        expect(res.body).toMatchObject({ message: "Something went wrong", success: false });
        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toHaveLength(0));
        expect(await Post.countDocuments({})).toBe(0);
    });

    it("requires authentication", async () => {
        expectError(await t.request.post("/api/posts").send({ content: "x" }), 401, "NO_TOKEN");
    });
});

describe("posts: who can read a post", () => {
    const setup = async () => {
        const owner = await createUser();
        const follower = await createUser();
        const pending = await createUser();
        const stranger = await createUser();
        await seedFollow(follower, owner);
        await seedFollow(pending, owner, { status: FollowStatus.PENDING });
        return { owner, follower, pending, stranger };
    };

    const read = (postId: string, viewer?: TestUser) => {
        const req = t.request.get(`/api/posts/${postId}`);
        return viewer ? req.set(viewer.auth) : req;
    };

    it("public posts are readable by everyone, with isOwner only for the author", async () => {
        const { owner, follower, stranger } = await setup();
        const post = await seedPost(owner, { visibility: "public" });

        for (const viewer of [owner, follower, stranger, undefined]) {
            const res = await read(String(post._id), viewer);
            expect(res.status).toBe(200);
            expect(res.body.data.isOwner).toBe(viewer === owner);
            expect(res.body.data.author._id).toBe(owner.id);
        }
    });

    it("followers-only posts return 403 to everyone except the author and accepted followers", async () => {
        const { owner, follower, pending, stranger } = await setup();
        const post = await seedPost(owner, { visibility: "followers" });

        expect((await read(String(post._id), owner)).status).toBe(200);
        expect((await read(String(post._id), follower)).status).toBe(200);
        for (const viewer of [pending, stranger, undefined]) {
            expectError(await read(String(post._id), viewer), 403, "FOLLOWERS_ONLY_POST");
        }
    });

    it("only_me posts return 404 to everyone except the author, so they stay hidden", async () => {
        const { owner, follower, pending, stranger } = await setup();
        const post = await seedPost(owner, { visibility: "only_me" });

        expect((await read(String(post._id), owner)).status).toBe(200);
        for (const viewer of [follower, pending, stranger, undefined]) {
            expectError(await read(String(post._id), viewer), 404, "POST_NOT_FOUND");
        }
    });

    it("a private account's public posts need an accepted follow", async () => {
        const owner = await createUser({ isPrivate: true });
        const follower = await createUser();
        const stranger = await createUser();
        await seedFollow(follower, owner);
        const post = await seedPost(owner, { visibility: "public" });

        expect((await read(String(post._id), owner)).status).toBe(200);
        expect((await read(String(post._id), follower)).status).toBe(200);
        expectError(await read(String(post._id), stranger), 403, "FOLLOWERS_ONLY_POST");
        expectError(await read(String(post._id)), 403, "FOLLOWERS_ONLY_POST");
    });

    it("answers 404 for unknown, deleted and orphaned posts and 400 for a bad id", async () => {
        const owner = await createUser();
        const viewer = await createUser();
        const deleted = await seedPost(owner, { isDeleted: true, deletedAt: new Date() });
        const unverifiedOwner = await createUser({ isVerified: false });
        const hidden = await seedPost(unverifiedOwner);
        const goneOwner = await createUser({ isDeleted: true });
        const orphan = await seedPost(goneOwner);

        expectError(await read("a".repeat(24), viewer), 404, "POST_NOT_FOUND");
        expectError(await read(String(deleted._id), viewer), 404, "POST_NOT_FOUND");
        expectError(await read(String(deleted._id), owner), 404, "POST_NOT_FOUND");
        expectError(await read(String(hidden._id), viewer), 404, "POST_NOT_FOUND");
        expectError(await read(String(orphan._id), viewer), 404, "POST_NOT_FOUND");
        expectError(await read("not-an-id", viewer), 400, "VALIDATION_ERROR");
    });
});

describe("posts: my posts", () => {
    it("lists only my live posts, newest first, with pagination", async () => {
        const me = await createUser();
        const other = await createUser();
        await seedPost(me, { content: "oldest", createdAt: new Date("2024-01-01") });
        await seedPost(me, { content: "middle", createdAt: new Date("2024-02-01") });
        await seedPost(me, { content: "newest", createdAt: new Date("2024-03-01") });
        await seedPost(me, { content: "deleted", isDeleted: true, createdAt: new Date("2024-04-01") });
        await seedPost(other, { content: "someone else's" });

        const first = await t.request.get("/api/posts?limit=2&page=1").set(me.auth);
        const second = await t.request.get("/api/posts?limit=2&page=2").set(me.auth);

        expect(first.status).toBe(200);
        expect(first.body.data.map((post: { content: string }) => post.content)).toEqual(["newest", "middle"]);
        expect(first.body.data.every((post: { isOwner: boolean }) => post.isOwner)).toBe(true);
        expect(first.body.pagination).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2, hasNextPage: true });
        expect(second.body.data.map((post: { content: string }) => post.content)).toEqual(["oldest"]);
        expect(second.body.pagination.hasNextPage).toBe(false);
    });

    it("requires authentication and validates the page", async () => {
        const me = await createUser();
        expectError(await t.request.get("/api/posts"), 401, "NO_TOKEN");
        expectError(await t.request.get("/api/posts?limit=100").set(me.auth), 400, "VALIDATION_ERROR");
    });
});

describe("posts: update", () => {
    it("edits the content, marks the post as edited and stores the change", async () => {
        const me = await createUser();
        const post = await createPost(me, { content: "before" });

        const res = await patch(me, post._id, { content: "after" });

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ content: "after", isEdited: true });
        const stored = await Post.findById(post._id).lean();
        expect(stored?.content).toBe("after");
        expect(stored?.editedAt).toBeInstanceOf(Date);
    });

    it("changing only the visibility or allowsComments is not an edit", async () => {
        const me = await createUser();
        const post = await createPost(me, { content: "same" });

        const res = await patch(me, post._id, { visibility: "only_me", allowsComments: false });

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ visibility: "only_me", allowsComments: false, isEdited: false });
        const stored = await Post.findById(post._id).lean();
        expect(stored?.visibility).toBe("only_me");
        expect(stored?.allowsComments).toBe(false);
        expect(stored?.editedAt).toBeUndefined();
    });

    it("adds an attachment and uploads it to S3", async () => {
        const me = await createUser();
        const post = await createPost(me, { content: "x" }, [image()]);
        const added = image("second.png");

        const res = await patch(me, post._id, {}, [added]);

        expect(res.status).toBe(200);
        expect(res.body.data.isEdited).toBe(true);
        const stored = await Post.findById(post._id).lean();
        expect(stored?.attachments).toHaveLength(2);
        const keys = (stored?.attachments ?? []).map((item) => item.key);
        expect(t.fakes.cloud.keys()).toEqual([...keys].sort());
        expect(t.fakes.cloud.get(keys[1] ?? "")?.body.equals(added.buffer)).toBe(true);
    });

    it("removes an attachment and deletes its S3 object, keeping the others", async () => {
        const me = await createUser();
        const post = await createPost(me, { content: "x" }, [image(), image()]);
        const [removed, kept] = post.attachments;
        const before = await Post.findById(post._id).lean();
        const removedKey = before?.attachments.find((item) => String(item._id) === removed?._id)?.key ?? "";
        const keptKey = before?.attachments.find((item) => String(item._id) === kept?._id)?.key ?? "";

        const res = await patch(me, post._id, { removeAttachments: [removed?._id] });

        expect(res.status).toBe(200);
        expect(res.body.data.attachments.map((item: { _id: string }) => item._id)).toEqual([kept?._id]);
        const stored = await Post.findById(post._id).lean();
        expect((stored?.attachments ?? []).map((item) => item.key)).toEqual([keptKey]);
        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toEqual([keptKey]));
        expect(t.fakes.cloud.has(removedKey)).toBe(false);
    });

    it("replaces an attachment in one request, accepting a comma separated id list from multipart forms", async () => {
        const me = await createUser();
        const post = await createPost(me, { content: "x" }, [image()]);
        const oldKey = (await Post.findById(post._id).lean())?.attachments[0]?.key ?? "";

        const res = await patch(me, post._id, { removeAttachments: post.attachments[0]?._id }, [image("new.png")]);

        expect(res.status).toBe(200);
        const newKey = (await Post.findById(post._id).lean())?.attachments[0]?.key ?? "";
        expect(newKey).not.toBe(oldKey);
        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toEqual([newKey]));
    });

    it("refuses invalid updates and leaves the post and its files untouched", async () => {
        const me = await createUser();
        const post = await createPost(me, { content: "" }, [image()]);
        const before = await Post.findById(post._id).lean();
        const files = t.fakes.cloud.keys();

        expectError(await patch(me, post._id, {}), 400, "NOTHING_TO_UPDATE");
        expectError(await patch(me, post._id, { removeAttachments: ["a".repeat(24)] }), 400, "ATTACHMENT_NOT_FOUND");
        expectError(await patch(me, post._id, { removeAttachments: [post.attachments[0]?._id] }), 400, "EMPTY_POST");
        expectError(await patch(me, post._id, { content: "x".repeat(2001) }), 400, "VALIDATION_ERROR");
        expectError(await patch(me, post._id, { userId: "a".repeat(24) }), 400, "VALIDATION_ERROR");
        expectError(await patch(me, post._id, {}, [fakeImage()]), 415, "INVALID_FILE_CONTENT");
        expectError(await patch(me, "not-an-id", { content: "x" }), 400, "VALIDATION_ERROR");
        await settle(100);

        const after = await Post.findById(post._id).lean();
        expect(after?.attachments.map((item) => item.key)).toEqual(before?.attachments.map((item) => item.key));
        expect(after?.content).toBe("");
        expect(t.fakes.cloud.keys()).toEqual(files);
    });

    it("refuses to go over 4 attachments without uploading the new file", async () => {
        const me = await createUser();
        const post = await createPost(me, { content: "x" }, [image(), image(), image(), image()]);
        const files = t.fakes.cloud.keys();

        const res = await patch(me, post._id, {}, [image()]);

        expectError(res, 400, "TOO_MANY_ATTACHMENTS");
        expect(t.fakes.cloud.keys()).toEqual(files);
        expect((await Post.findById(post._id).lean())?.attachments).toHaveLength(4);
    });

    it("someone else can't update my post: 403, and nothing changes or gets uploaded", async () => {
        const owner = await createUser();
        const intruder = await createUser();
        const post = await createPost(owner, { content: "original" }, [image()]);
        const files = t.fakes.cloud.keys();
        const before = await Post.findById(post._id).lean();

        const res = await patch(intruder, post._id, { content: "hacked", visibility: "only_me" }, [image()]);

        expectError(res, 403, "NOT_POST_OWNER");
        await settle(100);
        const after = await Post.findById(post._id).lean();
        expect(after?.content).toBe("original");
        expect(after?.visibility).toBe("public");
        expect(after?.editedAt).toBeUndefined();
        expect(after?.attachments.map((item) => item.key)).toEqual(before?.attachments.map((item) => item.key));
        expect(t.fakes.cloud.keys()).toEqual(files);
    });

    it("hidden and missing posts look the same to a non-owner: 404", async () => {
        const owner = await createUser();
        const intruder = await createUser();
        const hidden = await seedPost(owner, { visibility: "only_me" });
        const deleted = await seedPost(owner, { isDeleted: true });

        expectError(await patch(intruder, String(hidden._id), { content: "x" }), 404, "POST_NOT_FOUND");
        expectError(await patch(owner, String(deleted._id), { content: "x" }), 404, "POST_NOT_FOUND");
        expectError(await t.request.patch(`/api/posts/${hidden._id}`).send({ content: "x" }), 401, "NO_TOKEN");
        expect((await Post.findById(hidden._id).lean())?.content).toBe("seeded post");
    });
});

describe("posts: delete", () => {
    it("soft-deletes the post, its comments and every S3 file involved", async () => {
        const owner = await createUser();
        const commenter = await createUser();
        const post = await createPost(owner, { content: "doomed" }, [image(), video()]);
        const otherPost = await createPost(owner, { content: "survivor" }, [image()]);

        const commentWithImage = await t.request
            .post(`/api/posts/${post._id}/comments`)
            .set(commenter.auth)
            .field("content", "nice")
            .attach("attachment", png(), { filename: "c.png", contentType: "image/png" });
        expect(commentWithImage.status).toBe(201);
        await t.request.post(`/api/posts/${post._id}/comments`).set(commenter.auth).send({ content: "text only" });
        const survivingComment = await t.request
            .post(`/api/posts/${otherPost._id}/comments`)
            .set(commenter.auth)
            .field("content", "elsewhere")
            .attach("attachment", png(), { filename: "d.png", contentType: "image/png" });
        expect(survivingComment.status).toBe(201);
        expect(t.fakes.cloud.keys()).toHaveLength(5);

        const res = await t.request.delete(`/api/posts/${post._id}`).set(owner.auth);

        expect(res.status).toBe(200);
        const stored = await Post.findById(post._id).lean();
        expect(stored?.isDeleted).toBe(true);
        expect(stored?.deletedAt).toBeInstanceOf(Date);
        expect(stored?.attachments).toHaveLength(0);

        const comments = await Comment.find({ postId: post._id }).lean();
        expect(comments).toHaveLength(2);
        for (const comment of comments) {
            expect(comment.isDeleted).toBe(true);
            expect(comment.deletedAt).toBeInstanceOf(Date);
            expect(comment.attachment).toBeUndefined();
        }

        await vi.waitFor(() => expect(t.fakes.cloud.keys()).toHaveLength(2));
        expect(t.fakes.cloud.keysUnder(commentFolder(commenter))).toHaveLength(1);
        expect(t.fakes.cloud.keysUnder(postFolder(owner))).toHaveLength(1);

        expect((await Comment.findById(survivingComment.body.data._id).lean())?.isDeleted).toBe(false);
        expect((await Post.findById(otherPost._id).lean())?.isDeleted).toBe(false);

        expectError(await t.request.get(`/api/posts/${post._id}`).set(owner.auth), 404, "POST_NOT_FOUND");
        expectError(await t.request.get(`/api/posts/${post._id}/comments`).set(owner.auth), 404, "POST_NOT_FOUND");
        const mine = await t.request.get("/api/posts").set(owner.auth);
        expect(mine.body.data.map((item: { _id: string }) => item._id)).toEqual([otherPost._id]);
    });

    it("someone else can't delete my post: 403 and nothing is removed", async () => {
        const owner = await createUser();
        const intruder = await createUser();
        const post = await createPost(owner, { content: "mine" }, [image()]);

        const res = await t.request.delete(`/api/posts/${post._id}`).set(intruder.auth);

        expectError(res, 403, "NOT_POST_OWNER");
        await settle(100);
        expect((await Post.findById(post._id).lean())?.isDeleted).toBe(false);
        expect(t.fakes.cloud.keys()).toHaveLength(1);
    });

    it("answers 404 for hidden, already deleted and unknown posts and requires authentication", async () => {
        const owner = await createUser();
        const intruder = await createUser();
        const hidden = await seedPost(owner, { visibility: "only_me" });
        const post = await createPost(owner, { content: "once" });

        expectError(await t.request.delete(`/api/posts/${hidden._id}`).set(intruder.auth), 404, "POST_NOT_FOUND");
        expectError(await t.request.delete(`/api/posts/${"a".repeat(24)}`).set(owner.auth), 404, "POST_NOT_FOUND");
        expect((await t.request.delete(`/api/posts/${post._id}`).set(owner.auth)).status).toBe(200);
        expectError(await t.request.delete(`/api/posts/${post._id}`).set(owner.auth), 404, "POST_NOT_FOUND");
        expectError(await t.request.delete(`/api/posts/${post._id}`), 401, "NO_TOKEN");
        expect((await Post.findById(hidden._id).lean())?.isDeleted).toBe(false);
    });
});
