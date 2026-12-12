import { describe, expect, it } from "vitest";
import { PostVisibility } from "../../src/modules/post/enum/enum.js";
import { FollowStatus } from "../../src/modules/user/enum/enum.js";
import { expectError, useTestApp } from "../helpers/app.js";
import { feedPlan, feedPlanWithCursor } from "../helpers/internals.js";
import { createUser, seedBlock, seedFollow, seedFriends, type TestUser } from "../helpers/users.js";

const t = useTestApp();
const { Post, User } = t.db.models;

const seedPost = async (owner: TestUser, visibility = PostVisibility.PUBLIC, extra: Record<string, unknown> = {}) =>
    String((await Post.create({ userId: owner.id, content: `post ${visibility}`, visibility, ...extra }))._id);

const feed = (who: TestUser | null, query = "") => {
    const request = t.request.get(`/api/feed${query}`);
    return who ? request.set(who.auth) : request;
};
const ids = (res: { body: { data: { _id: string }[] } }): string[] => res.body.data.map((post) => post._id);
const feedIds = async (who: TestUser, query = ""): Promise<string[]> => ids(await feed(who, query));

describe("feed", () => {
    it("includes my posts of every visibility", async () => {
        const me = await createUser();
        const a = await seedPost(me, PostVisibility.PUBLIC);
        const b = await seedPost(me, PostVisibility.FOLLOWERS);
        const c = await seedPost(me, PostVisibility.ONLY_ME);

        const res = await feed(me);

        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(ids(res).sort()).toEqual([a, b, c].sort());
        expect(res.body.pagination).toEqual({ nextCursor: null, hasNextPage: false });
        expect(res.body.data[0].author.userName).toBe(me.userName);
        expect(res.body.data[0].isOwner).toBe(true);
    });

    it("includes followed users' public and followers posts and friends' posts, including private accounts", async () => {
        const me = await createUser();
        const followed = await createUser();
        const followedPrivate = await createUser({ isPrivate: true });
        const friend = await createUser();
        const friendPrivate = await createUser({ isPrivate: true });
        await seedFollow(me, followed);
        await seedFollow(me, followedPrivate);
        await seedFriends(me, friend);
        await seedFriends(me, friendPrivate);

        const expected = [
            await seedPost(followed, PostVisibility.PUBLIC),
            await seedPost(followed, PostVisibility.FOLLOWERS),
            await seedPost(followedPrivate, PostVisibility.FOLLOWERS),
            await seedPost(friend, PostVisibility.FOLLOWERS),
            await seedPost(friendPrivate, PostVisibility.FOLLOWERS),
            await seedPost(friendPrivate, PostVisibility.PUBLIC),
        ];

        const res = await feed(me);

        expect(res.status).toBe(200);
        expect(ids(res).sort()).toEqual(expected.sort());
        const authors = new Set(res.body.data.map((post: { author: { _id: string } }) => post.author._id));
        expect(authors).toEqual(new Set([followed.id, followedPrivate.id, friend.id, friendPrivate.id]));
    });

    it("excludes only_me of others, pending follows, strangers and deleted posts", async () => {
        const me = await createUser();
        const followed = await createUser();
        const pending = await createUser({ isPrivate: true });
        const stranger = await createUser();
        await seedFollow(me, followed);
        await seedFollow(me, pending, { status: FollowStatus.PENDING });

        const visible = await seedPost(followed, PostVisibility.PUBLIC);
        await seedPost(followed, PostVisibility.ONLY_ME);
        await seedPost(followed, PostVisibility.PUBLIC, { isDeleted: true, deletedAt: new Date() });
        await seedPost(pending, PostVisibility.PUBLIC);
        await seedPost(pending, PostVisibility.FOLLOWERS);
        await seedPost(stranger, PostVisibility.PUBLIC);

        expect(await feedIds(me)).toEqual([visible]);
    });

    it("excludes inactive authors", async () => {
        const me = await createUser();
        const gone = await createUser();
        const unverified = await createUser();
        await seedFollow(me, gone);
        await seedFollow(me, unverified);
        await seedPost(gone);
        await seedPost(unverified);
        await User.updateOne({ _id: gone.id }, { $set: { isDeleted: true } });
        await User.updateOne({ _id: unverified.id }, { $set: { isVerified: false } });

        expect(await feedIds(me)).toEqual([]);
    });

    it("excludes blocked users in both directions, through the block endpoint", async () => {
        const me = await createUser();
        const blockedByMe = await createUser();
        const blockedMe = await createUser();
        const kept = await createUser();
        for (const user of [blockedByMe, blockedMe, kept]) await seedFollow(me, user);
        await seedFriends(me, blockedMe);
        const keptPost = await seedPost(kept);
        await seedPost(blockedByMe);
        await seedPost(blockedMe);
        expect((await feedIds(me)).length).toBe(3);

        expect((await t.request.post(`/api/blocks/${blockedByMe.id}`).set(me.auth)).status).toBe(201);
        expect((await t.request.post(`/api/blocks/${me.id}`).set(blockedMe.auth)).status).toBe(201);

        expect(await feedIds(me)).toEqual([keptPost]);
    });

    it("drops an author's posts after unfollow, unfriend and block", async () => {
        const me = await createUser();
        const followed = await createUser();
        const friend = await createUser();
        const blocked = await createUser();
        await seedFollow(me, followed);
        await seedFriends(me, friend);
        await seedFollow(me, blocked);
        const followedPost = await seedPost(followed);
        const friendPost = await seedPost(friend, PostVisibility.FOLLOWERS);
        const blockedPost = await seedPost(blocked);

        expect((await feedIds(me)).sort()).toEqual([followedPost, friendPost, blockedPost].sort());

        expect((await t.request.delete(`/api/users/${followed.id}/follow`).set(me.auth)).status).toBe(200);
        expect((await feedIds(me)).sort()).toEqual([friendPost, blockedPost].sort());

        expect((await t.request.delete(`/api/friends/${friend.id}`).set(me.auth)).status).toBe(200);
        expect(await feedIds(me)).toEqual([blockedPost]);

        expect((await t.request.post(`/api/blocks/${blocked.id}`).set(me.auth)).status).toBe(201);
        expect(await feedIds(me)).toEqual([]);
    });

    it("pages by cursor without repeats or gaps, including equal createdAt and posts created between requests", async () => {
        const me = await createUser();
        const other = await createUser();
        await seedFollow(me, other);

        const sameTime = new Date("2030-01-01T00:00:00.000Z");
        const oldTime = new Date("2029-01-01T00:00:00.000Z");
        const tied: string[] = [];
        for (let i = 0; i < 4; i++) tied.push(await seedPost(i % 2 ? me : other, PostVisibility.PUBLIC, { createdAt: sameTime }));
        const older: string[] = [];
        for (let i = 0; i < 3; i++) older.push(await seedPost(other, PostVisibility.PUBLIC, { createdAt: new Date(oldTime.getTime() - i * 1000) }));

        const all = [...tied.sort().reverse(), ...older];

        const first = await feed(me, "?limit=3");
        expect(first.status).toBe(200);
        expect(first.body.pagination.hasNextPage).toBe(true);
        expect(typeof first.body.pagination.nextCursor).toBe("string");

        await seedPost(other, PostVisibility.PUBLIC, { createdAt: new Date("2031-01-01T00:00:00.000Z") });
        await seedPost(other, PostVisibility.PUBLIC, { createdAt: sameTime });

        const seen = [...ids(first)];
        let cursor: string | null = first.body.pagination.nextCursor;
        let guard = 0;
        while (cursor && guard++ < 10) {
            const page = await feed(me, `?limit=3&cursor=${cursor}`);
            expect(page.status).toBe(200);
            seen.push(...ids(page));
            cursor = page.body.pagination.nextCursor;
            if (!page.body.pagination.hasNextPage) expect(cursor).toBeNull();
        }

        expect(new Set(seen).size).toBe(seen.length);
        const originals = seen.filter((id) => all.includes(id));
        expect(originals).toEqual(all.filter((id) => seen.includes(id)));
        expect(seen.slice(0, 3)).toEqual(all.slice(0, 3));
        const missing = all.filter((id) => !seen.includes(id));
        expect(missing).toEqual([]);
        expect(seen.length).toBeLessThanOrEqual(all.length + 1);
    });

    it("rejects a malformed cursor, a bad limit and a missing token", async () => {
        const me = await createUser();

        for (const query of ["?cursor=not-a-cursor", `?cursor=${Buffer.from("{}").toString("base64url")}`]) {
            const res = await feed(me, query);
            expectError(res, 400, "VALIDATION_ERROR");
            expect(res.body.details.issues[0].path).toBe("cursor");
        }
        expectError(await feed(me, "?limit=51"), 400, "VALIDATION_ERROR");
        expectError(await feed(null), 401, "NO_TOKEN");
    });

    it("uses the new index with a merge of the authors' ranges and no blocking sort", async () => {
        const me = await createUser();
        const authors = await Promise.all([createUser(), createUser(), createUser()]);
        for (const author of authors) await seedPost(author);
        await Post.syncIndexes();

        const authorIds = [me.id, ...authors.map((a) => a.id)];
        const first = await feedPlan(t.container, me.id, authorIds);
        const second = await feedPlanWithCursor(t.container, me.id, authorIds);
        for (const plan of [first, second]) {
            const winning = JSON.stringify(JSON.parse(plan).queryPlanner.winningPlan);
            expect(winning).toContain("userId_1_isDeleted_1_createdAt_-1__id_-1");
            expect(winning).toContain("SORT_MERGE");
            expect(winning).not.toMatch(/"stage":"SORT"/);
            expect(winning).not.toContain("COLLSCAN");
        }
    });
});

describe("profile posts", () => {
    const profilePosts = (who: TestUser | null, target: TestUser, query = "") => {
        const request = t.request.get(`/api/users/${target.id}/posts${query}`);
        return who ? request.set(who.auth) : request;
    };

    const seedAll = async (owner: TestUser) => ({
        pub: await seedPost(owner, PostVisibility.PUBLIC),
        followers: await seedPost(owner, PostVisibility.FOLLOWERS),
        onlyMe: await seedPost(owner, PostVisibility.ONLY_ME),
    });

    it("shows the owner all their non-deleted posts, newest first", async () => {
        const owner = await createUser();
        const posts = await seedAll(owner);
        await seedPost(owner, PostVisibility.PUBLIC, { isDeleted: true, deletedAt: new Date() });

        const res = await profilePosts(owner, owner);

        expect(res.status).toBe(200);
        expect(ids(res)).toEqual([posts.onlyMe, posts.followers, posts.pub]);
        expect(res.body.pagination).toMatchObject({ page: 1, total: 3, hasNextPage: false });
    });

    it("shows a follower and a friend of a private account public and followers posts", async () => {
        const owner = await createUser();
        const privateOwner = await createUser({ isPrivate: true });
        const follower = await createUser();
        const friend = await createUser();
        await seedFollow(follower, owner);
        await seedFollow(follower, privateOwner);
        await seedFriends(privateOwner, friend);
        const posts = await seedAll(owner);
        const privatePosts = await seedAll(privateOwner);

        expect(ids(await profilePosts(follower, owner))).toEqual([posts.followers, posts.pub]);
        expect(ids(await profilePosts(follower, privateOwner))).toEqual([privatePosts.followers, privatePosts.pub]);
        expect(ids(await profilePosts(friend, privateOwner))).toEqual([privatePosts.followers, privatePosts.pub]);
    });

    it("shows strangers and anonymous viewers only public posts of a public account and 403 on a private one", async () => {
        const owner = await createUser();
        const privateOwner = await createUser({ isPrivate: true });
        const stranger = await createUser();
        const pending = await createUser();
        await seedFollow(pending, privateOwner, { status: FollowStatus.PENDING });
        const posts = await seedAll(owner);
        await seedAll(privateOwner);

        expect(ids(await profilePosts(stranger, owner))).toEqual([posts.pub]);
        expect(ids(await profilePosts(null, owner))).toEqual([posts.pub]);
        expectError(await profilePosts(stranger, privateOwner), 403, "PRIVATE_ACCOUNT");
        expectError(await profilePosts(pending, privateOwner), 403, "PRIVATE_ACCOUNT");
        expectError(await profilePosts(null, privateOwner), 403, "PRIVATE_ACCOUNT");
    });

    it("applies the profile block rule", async () => {
        const owner = await createUser();
        const viewer = await createUser();
        const follower = await createUser();
        await seedAll(owner);
        await seedFollow(follower, owner);

        await seedBlock(owner, viewer);
        expectError(await profilePosts(viewer, owner), 404, "USER_NOT_FOUND");

        const blocker = await createUser();
        await seedAll(blocker);
        await seedBlock(viewer, blocker);
        expectError(await profilePosts(viewer, blocker), 403, "YOU_BLOCKED_USER");

        const both = await createUser();
        await seedBlock(both, viewer);
        await seedBlock(viewer, both);
        expectError(await profilePosts(viewer, both), 404, "USER_NOT_FOUND");

        await seedBlock(owner, follower);
        expectError(await profilePosts(follower, owner), 404, "USER_NOT_FOUND");
    });

    it("returns 404 for unknown, deleted and unverified users and 400 for a bad id", async () => {
        const viewer = await createUser();
        const deleted = await createUser({ isDeleted: true });
        const unverified = await createUser({ isVerified: false });

        expectError(await profilePosts(viewer, deleted), 404, "USER_NOT_FOUND");
        expectError(await profilePosts(viewer, unverified), 404, "USER_NOT_FOUND");
        const unknown = await t.request.get(`/api/users/${"a".repeat(24)}/posts`).set(viewer.auth);
        expectError(unknown, 404, "USER_NOT_FOUND");
        expectError(await t.request.get("/api/users/nope/posts").set(viewer.auth), 400, "VALIDATION_ERROR");
        expectError(await t.request.get(`/api/users/${viewer.id}/posts?limit=51`).set(viewer.auth), 400, "VALIDATION_ERROR");
    });

    it("paginates newest first", async () => {
        const owner = await createUser();
        const created: string[] = [];
        for (let i = 0; i < 5; i++) {
            created.push(await seedPost(owner, PostVisibility.PUBLIC, { createdAt: new Date(Date.UTC(2030, 0, 1 + i)) }));
        }
        const newestFirst = [...created].reverse();

        const first = await profilePosts(null, owner, "?page=1&limit=2");
        const second = await profilePosts(null, owner, "?page=2&limit=2");
        const third = await profilePosts(null, owner, "?page=3&limit=2");

        expect(ids(first)).toEqual(newestFirst.slice(0, 2));
        expect(ids(second)).toEqual(newestFirst.slice(2, 4));
        expect(ids(third)).toEqual(newestFirst.slice(4));
        expect(first.body.pagination).toEqual({ page: 1, limit: 2, total: 5, totalPages: 3, hasNextPage: true });
        expect(third.body.pagination.hasNextPage).toBe(false);
        expect(first.body.data[0].author.userName).toBe(owner.userName);
    });
});
