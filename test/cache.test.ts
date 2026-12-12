import crypto from "node:crypto";
import { Types } from "mongoose";
import { describe, expect, it, vi } from "vitest";
import { PostVisibility } from "../src/modules/post/enum/enum.js";
import { expectError, settle, useTestApp, type ApiResponse } from "./helpers/app.js";
import { png } from "./helpers/files.js";
import { responseCache } from "./helpers/internals.js";
import { miniApp } from "./helpers/mini-app.js";
import { routeTable } from "./helpers/routes.js";
import { createUser, seedFollow, seedFriends, type TestUser } from "./helpers/users.js";
import { TEST_WEBHOOK_SECRET } from "./setup/env.js";

const t = useTestApp();
const { Post, Comment } = t.db.models;
const cache = t.fakes.cache;

const get = (url: string, who?: TestUser | null) => {
    const request = t.request.get(url);
    return who ? request.set(who.auth) : request;
};

const xCache = (res: ApiResponse): string | undefined => res.headers["x-cache"];

const entries = (name: string, viewer?: TestUser | null): string[] =>
    cache.keys().filter((key) => key.startsWith(`cache:${name}:${viewer === undefined ? "" : (viewer?.id ?? "anon") + ":"}`));

const waitStored = async (name: string, viewer: TestUser | null, count = 1): Promise<void> => {
    await vi.waitFor(() => expect(entries(name, viewer).length).toBeGreaterThanOrEqual(count));
};

const warm = async (url: string, name: string, viewer: TestUser | null): Promise<ApiResponse> => {
    const first = await get(url, viewer);
    expect(first.status).toBe(200);
    expect(xCache(first)).toBe("MISS");
    await waitStored(name, viewer);
    const second = await get(url, viewer);
    expect(xCache(second)).toBe("HIT");
    expect(second.body).toEqual(first.body);
    return second;
};

const seedPost = async (owner: TestUser, visibility = PostVisibility.PUBLIC): Promise<string> =>
    String((await Post.create({ userId: owner.id, content: `post ${visibility}`, visibility }))._id);

const comment = async (who: TestUser, postId: string, content = "a comment"): Promise<string> => {
    const res = await t.request.post(`/api/posts/${postId}/comments`).set(who.auth).send({ content });
    expect(res.status).toBe(201);
    return res.body.data._id;
};

const reply = async (who: TestUser, commentId: string, content = "a reply"): Promise<string> => {
    const res = await t.request.post(`/api/comments/${commentId}/replies`).set(who.auth).send({ content });
    expect(res.status).toBe(201);
    return res.body.data._id;
};

const CACHED = [
    { method: "GET", path: "/api/users/:userId", name: "user-profile", ttl: 120 },
    { method: "GET", path: "/api/users/:userId/followers", name: "user-followers", ttl: 60 },
    { method: "GET", path: "/api/users/:userId/following", name: "user-following", ttl: 60 },
    { method: "GET", path: "/api/users/:userId/friends", name: "user-friends", ttl: 60 },
    { method: "GET", path: "/api/users/:userId/mutual-friends", name: "user-mutual-friends", ttl: 120 },
    { method: "GET", path: "/api/users/suggestions", name: "user-suggestions", ttl: 300 },
    { method: "GET", path: "/api/posts", name: "posts-mine", ttl: 60 },
    { method: "GET", path: "/api/posts/:postId", name: "post", ttl: 60 },
    { method: "GET", path: "/api/posts/:postId/comments", name: "post-comments", ttl: 60 },
    { method: "GET", path: "/api/comments/:commentId", name: "comment", ttl: 60 },
    { method: "GET", path: "/api/comments/:commentId/replies", name: "comment-replies", ttl: 60 },
] as const;

interface World {
    owner: TestUser;
    viewer: TestUser;
    postId: string;
    commentId: string;
}

const buildWorld = async (): Promise<World> => {
    const owner = await createUser();
    const viewer = await createUser();
    await seedFollow(viewer, owner);
    await seedFriends(viewer, owner);
    const postId = await seedPost(owner);
    const commentId = await comment(viewer, postId);
    await reply(owner, commentId);
    await settle();
    return { owner, viewer, postId, commentId };
};

const fill = (path: string, world: World): string =>
    path
        .replace(":userId", world.owner.id)
        .replace(":postId", world.postId)
        .replace(":commentId", world.commentId)
        .replace(":sessionId", world.viewer.sessionId)
        .replace(":notificationId", String(new Types.ObjectId()))
        .replace(":userName", world.owner.userName);

describe("cache: wiring", () => {
    const routes = routeTable(t.container);

    it("caches exactly the planned endpoints with their TTLs, after validate and right before the controller", () => {
        const cached = routes
            .filter((route) => route.cache)
            .map((route) => ({ method: route.method, path: route.path, name: route.cache?.name, ttl: route.cache?.ttl }));

        expect(cached).toEqual(expect.arrayContaining([...CACHED]));
        expect(cached).toHaveLength(CACHED.length);
        expect(routes.filter((route) => !route.cacheOrderOk)).toEqual([]);
    });

    it("never caches the feed, profile posts, search, username lookup, /me, requests, blocks or notifications", () => {
        const cachedPaths = new Set(routes.filter((route) => route.cache).map((route) => route.path));
        for (const path of [
            "/api/feed",
            "/api/users/:userId/posts",
            "/api/users/search",
            "/api/users/username/:userName",
            "/api/users/me",
            "/api/users/me/followers",
            "/api/users/me/follow-requests",
            "/api/users/:userId/friendship",
            "/api/friends",
            "/api/friends/requests/incoming",
            "/api/blocks",
            "/api/notifications",
            "/api/auth/sessions",
        ]) {
            expect(routes.some((route) => route.path === path)).toBe(true);
            expect(cachedPaths.has(path)).toBe(false);
        }
    });
});

describe("cache: hits and keys", () => {
    it.each(CACHED)("$path: the second GET by the same viewer is a HIT with the same body and a bounded TTL", async ({ path, name, ttl }) => {
        const world = await buildWorld();
        const url = fill(path, world);

        await warm(url, name, world.viewer);

        const [key] = entries(name, world.viewer);
        expect(key).toMatch(new RegExp(`^cache:${name}:${world.viewer.id}:[0-9.]+:[0-9a-f]{40}$`));
        expect(cache.rawKeys()).toContain(`${cache.keyPrefix}${key}`);
        expect(cache.keyPrefix.startsWith("social-test:")).toBe(true);
        const remaining = cache.ttl(key as string);
        expect(remaining).toBeGreaterThan(0);
        expect(remaining).toBeLessThanOrEqual(ttl);
    });

    it("gives a different viewer a MISS, and never shares an entry between anonymous and logged-in viewers", async () => {
        const { owner, viewer } = await buildWorld();
        const other = await createUser();
        const url = `/api/users/${owner.id}`;

        const anon = await warm(url, "user-profile", null);
        expect(anon.body.data.relationship).toBe("none");

        const asViewer = await get(url, viewer);
        expect(xCache(asViewer)).toBe("MISS");
        expect(asViewer.body.data.relationship).toBe("following");
        await waitStored("user-profile", viewer);

        const asOther = await get(url, other);
        expect(xCache(asOther)).toBe("MISS");
        expect(asOther.body.data.relationship).toBe("none");

        expect(entries("user-profile", null)).toHaveLength(1);
        expect(entries("user-profile", viewer)).toHaveLength(1);
        expect(xCache(await get(url, null))).toBe("HIT");
    });

    it("normalizes the query order, and a different query is a different entry", async () => {
        const { owner, viewer } = await buildWorld();

        await warm(`/api/users/${owner.id}/followers?page=1&limit=5`, "user-followers", viewer);

        expect(xCache(await get(`/api/users/${owner.id}/followers?limit=5&page=1`, viewer))).toBe("HIT");
        expect(xCache(await get(`/api/users/${owner.id}/followers?limit=6&page=1`, viewer))).toBe("MISS");
    });

    it("never serves a followers-only post cached for a follower to a non-follower", async () => {
        const owner = await createUser();
        const follower = await createUser();
        const stranger = await createUser();
        await seedFollow(follower, owner);
        const postId = await seedPost(owner, PostVisibility.FOLLOWERS);

        await warm(`/api/posts/${postId}`, "post", follower);
        await warm(`/api/posts/${postId}/comments`, "post-comments", follower);

        expectError(await get(`/api/posts/${postId}`, stranger), 403, "FOLLOWERS_ONLY_POST");
        expectError(await get(`/api/posts/${postId}`, null), 403, "FOLLOWERS_ONLY_POST");
        expectError(await get(`/api/posts/${postId}/comments`, stranger), 403, "FOLLOWERS_ONLY_POST");

        const hidden = await seedPost(owner, PostVisibility.ONLY_ME);
        await warm(`/api/posts/${hidden}`, "post", owner);
        expectError(await get(`/api/posts/${hidden}`, follower), 404, "POST_NOT_FOUND");
    });
});

describe("cache: access changes invalidate", () => {
    it("unfollow: a cached followers-only post becomes a 403 MISS", async () => {
        const owner = await createUser();
        const viewer = await createUser();
        await seedFollow(viewer, owner);
        const postId = await seedPost(owner, PostVisibility.FOLLOWERS);
        await warm(`/api/posts/${postId}`, "post", viewer);

        expect((await t.request.delete(`/api/users/${owner.id}/follow`).set(viewer.auth)).status).toBe(200);

        const after = await get(`/api/posts/${postId}`, viewer);
        expect(xCache(after)).toBe("MISS");
        expectError(after, 403, "FOLLOWERS_ONLY_POST");
    });

    it("unfriend: a private account's cached friends list becomes a 403 MISS", async () => {
        const owner = await createUser({ isPrivate: true });
        const viewer = await createUser();
        await seedFriends(viewer, owner);
        const url = `/api/users/${owner.id}/friends`;
        await warm(url, "user-friends", viewer);

        expect((await t.request.delete(`/api/friends/${viewer.id}`).set(owner.auth)).status).toBe(200);

        const after = await get(url, viewer);
        expect(xCache(after)).toBe("MISS");
        expectError(after, 403, "PRIVATE_ACCOUNT");
    });

    it("privacy switch: a cached followers list becomes a 403 MISS for a non-follower", async () => {
        const owner = await createUser();
        const viewer = await createUser();
        const url = `/api/users/${owner.id}/followers`;
        await warm(url, "user-followers", viewer);

        expect((await t.request.patch("/api/users/me/settings").set(owner.auth).send({ isPrivate: true })).status).toBe(200);

        const after = await get(url, viewer);
        expect(xCache(after)).toBe("MISS");
        expectError(after, 403, "PRIVATE_ACCOUNT");
    });

    it("block by the owner: a cached 200 profile and post become 404 MISSes for the viewer", async () => {
        const { owner, viewer, postId } = await buildWorld();
        await warm(`/api/users/${owner.id}`, "user-profile", viewer);
        await warm(`/api/posts/${postId}`, "post", viewer);

        expect((await t.request.post(`/api/blocks/${viewer.id}`).set(owner.auth)).status).toBe(201);

        const profile = await get(`/api/users/${owner.id}`, viewer);
        expect(xCache(profile)).toBe("MISS");
        expectError(profile, 404, "USER_NOT_FOUND");
        const post = await get(`/api/posts/${postId}`, viewer);
        expect(xCache(post)).toBe("MISS");
        expectError(post, 404, "POST_NOT_FOUND");
    });

    it("block by the viewer: the cached profile becomes a 403 YOU_BLOCKED_USER MISS, and unblock brings a fresh 200", async () => {
        const { owner, viewer } = await buildWorld();
        const url = `/api/users/${owner.id}`;
        await warm(url, "user-profile", viewer);

        expect((await t.request.post(`/api/blocks/${owner.id}`).set(viewer.auth)).status).toBe(201);

        const blocked = await get(url, viewer);
        expect(xCache(blocked)).toBe("MISS");
        expectError(blocked, 403, "YOU_BLOCKED_USER");

        expect((await t.request.delete(`/api/blocks/${owner.id}`).set(viewer.auth)).status).toBe(200);

        const unblocked = await get(url, viewer);
        expect(xCache(unblocked)).toBe("MISS");
        expect(unblocked.status).toBe(200);
        expect(unblocked.body.data.relationship).toBe("none");
        expect(unblocked.body.data.friendship).toBe("none");
    });

    it("post visibility change: a cached public post becomes a 403 MISS for a stranger", async () => {
        const owner = await createUser();
        const stranger = await createUser();
        const postId = await seedPost(owner);
        await warm(`/api/posts/${postId}`, "post", stranger);

        const update = await t.request.patch(`/api/posts/${postId}`).set(owner.auth).send({ visibility: PostVisibility.FOLLOWERS });
        expect(update.status).toBe(200);

        const after = await get(`/api/posts/${postId}`, stranger);
        expect(xCache(after)).toBe("MISS");
        expectError(after, 403, "FOLLOWERS_ONLY_POST");
    });
});

describe("cache: data changes invalidate", () => {
    it("post update: the cached post and the owner's list are MISSes with the new content", async () => {
        const { owner, viewer, postId } = await buildWorld();
        await warm(`/api/posts/${postId}`, "post", viewer);
        await warm("/api/posts", "posts-mine", owner);

        expect((await t.request.patch(`/api/posts/${postId}`).set(owner.auth).send({ content: "edited" })).status).toBe(200);

        const post = await get(`/api/posts/${postId}`, viewer);
        expect(xCache(post)).toBe("MISS");
        expect(post.body.data.content).toBe("edited");
        const mine = await get("/api/posts", owner);
        expect(xCache(mine)).toBe("MISS");
        expect(mine.body.data[0].content).toBe("edited");
    });

    it("comment create: the comment list, the post and the owner's list show the new comment", async () => {
        const owner = await createUser();
        const viewer = await createUser();
        const postId = await seedPost(owner);
        await warm(`/api/posts/${postId}/comments`, "post-comments", viewer);
        await warm(`/api/posts/${postId}`, "post", viewer);
        await warm("/api/posts", "posts-mine", owner);

        const commentId = await comment(viewer, postId, "fresh");

        const list = await get(`/api/posts/${postId}/comments`, viewer);
        expect(xCache(list)).toBe("MISS");
        expect(list.body.data.map((item: { _id: string }) => item._id)).toEqual([commentId]);
        const post = await get(`/api/posts/${postId}`, viewer);
        expect(xCache(post)).toBe("MISS");
        expect(post.body.data.commentsCount).toBe(1);
        const mine = await get("/api/posts", owner);
        expect(xCache(mine)).toBe("MISS");
        expect(mine.body.data[0].commentsCount).toBe(1);
    });

    it("reply create and delete: the comment and its replies are MISSes with fresh counts", async () => {
        const owner = await createUser();
        const viewer = await createUser();
        const postId = await seedPost(owner);
        const commentId = await comment(viewer, postId);
        await warm(`/api/comments/${commentId}`, "comment", viewer);
        await warm(`/api/comments/${commentId}/replies`, "comment-replies", viewer);

        const replyId = await reply(owner, commentId);

        const parent = await get(`/api/comments/${commentId}`, viewer);
        expect(xCache(parent)).toBe("MISS");
        expect(parent.body.data.repliesCount).toBe(1);
        await waitStored("comment", viewer, 2);
        const replies = await get(`/api/comments/${commentId}/replies`, viewer);
        expect(xCache(replies)).toBe("MISS");
        expect(replies.body.data.map((item: { _id: string }) => item._id)).toEqual([replyId]);
        await waitStored("comment-replies", viewer, 2);

        expect((await t.request.delete(`/api/comments/${replyId}`).set(owner.auth)).status).toBe(200);

        const parentAfter = await get(`/api/comments/${commentId}`, viewer);
        expect(xCache(parentAfter)).toBe("MISS");
        expect(parentAfter.body.data.repliesCount).toBe(0);
        const repliesAfter = await get(`/api/comments/${commentId}/replies`, viewer);
        expect(xCache(repliesAfter)).toBe("MISS");
        expect(repliesAfter.body.data).toEqual([]);
        expect((await Comment.findById(replyId).lean())?.isDeleted).toBe(true);
    });

    it("profile update: the cached profile is a MISS with the new bio", async () => {
        const { owner, viewer } = await buildWorld();
        await warm(`/api/users/${owner.id}`, "user-profile", viewer);

        expect((await t.request.patch("/api/users/me").set(owner.auth).send({ bio: "new bio" })).status).toBe(200);

        const after = await get(`/api/users/${owner.id}`, viewer);
        expect(xCache(after)).toBe("MISS");
        expect(after.body.data.bio).toBe("new bio");
    });

    it("profile picture upload: the cached profile is a MISS with the new picture", async () => {
        const { owner, viewer } = await buildWorld();
        const before = await warm(`/api/users/${owner.id}`, "user-profile", viewer);
        expect(before.body.data.profilePicture).toBeNull();

        const upload = await t.request
            .patch("/api/users/me/profile-picture")
            .set(owner.auth)
            .attach("image", png(), { filename: "a.png", contentType: "image/png" });
        expect(upload.status).toBe(200);

        const after = await get(`/api/users/${owner.id}`, viewer);
        expect(xCache(after)).toBe("MISS");
        expect(after.body.data.profilePicture).toEqual(expect.any(String));
    });

    it("profile picture webhook: the cached profile is a MISS with the new picture", async () => {
        const { owner, viewer } = await buildWorld();
        await warm(`/api/users/${owner.id}`, "user-profile", viewer);
        const key = `social-app/users/${owner.id}/profile/${crypto.randomUUID()}.png`;
        t.fakes.cloud.put(key, png(), "image/png");

        const hook = await t.request.post("/api/users/profile-picture/webhook").set("x-webhook-secret", TEST_WEBHOOK_SECRET).send({ key });
        expect(hook.body.data.applied).toBe(true);

        const after = await get(`/api/users/${owner.id}`, viewer);
        expect(xCache(after)).toBe("MISS");
        expect(after.body.data.profilePicture).toEqual(expect.any(String));
    });

    it("follow: a cached profile is a MISS with the new follower count", async () => {
        const owner = await createUser();
        const viewer = await createUser();
        const fan = await createUser();
        await warm(`/api/users/${owner.id}`, "user-profile", viewer);

        expect((await t.request.post(`/api/users/${owner.id}/follow`).set(fan.auth)).status).toBe(201);

        const after = await get(`/api/users/${owner.id}`, viewer);
        expect(xCache(after)).toBe("MISS");
        expect(after.body.data.followersCount).toBe(1);
    });
});

describe("cache: what is stored", () => {
    it("does not store 4xx responses", async () => {
        const viewer = await createUser();
        const missing = String(new Types.ObjectId());

        const first = await get(`/api/posts/${missing}`, viewer);
        expectError(first, 404, "POST_NOT_FOUND");
        expect(xCache(first)).toBe("MISS");
        await settle();

        expect(entries("post")).toEqual([]);
        expect(xCache(await get(`/api/posts/${missing}`, viewer))).toBe("MISS");
    });

    it("does not store a response that sets a cookie", async () => {
        const { request } = miniApp((app) => {
            app.get("/cookie", responseCache(t.container).withCache({ name: "mini-cookie", ttl: 60, scope: () => [] }), (_req, res) => {
                res.cookie("session", "x").json({ ok: true });
            });
        });

        expect(xCache(await request.get("/cookie"))).toBe("MISS");
        await settle();

        expect(entries("mini-cookie")).toEqual([]);
        expect(xCache(await request.get("/cookie"))).toBe("MISS");
    });

    it("stores a body up to 256 KB and skips a larger one", async () => {
        const { request } = miniApp((app) => {
            const withCache = responseCache(t.container).withCache({ name: "mini-size", ttl: 60, scope: () => [] });
            app.get("/size/:kb", withCache, (req, res) => {
                res.json({ data: "x".repeat(Number(req.params["kb"]) * 1024 - 20) });
            });
        });

        await request.get("/size/200");
        await waitStored("mini-size", null);
        expect(xCache(await request.get("/size/200"))).toBe("HIT");

        await request.get("/size/300");
        await settle();
        expect(entries("mini-size")).toHaveLength(1);
        expect(xCache(await request.get("/size/300"))).toBe("MISS");
    });

    it("respects a smaller per-route body limit", async () => {
        const { request } = miniApp((app) => {
            const withCache = responseCache(t.container).withCache({ name: "mini-small", ttl: 60, scope: () => [], maxBodyBytes: 64 });
            app.get("/small", withCache, (_req, res) => {
                res.json({ data: "y".repeat(100) });
            });
        });

        await request.get("/small");
        await settle();

        expect(entries("mini-small")).toEqual([]);
    });
});

describe("cache: Redis down", () => {
    it("serves every cached endpoint uncached when the provider is not ready, and the rate limit fails open", async () => {
        const world = await buildWorld();
        cache.setReady(false);

        for (const { path } of CACHED) {
            const res = await get(fill(path, world), world.viewer);
            expect(res.status, path).toBe(200);
            expect(xCache(res), path).toBeUndefined();
        }
        await settle();
        expect(cache.keys().filter((key) => key.startsWith("cache:"))).toEqual([]);

        for (let n = 0; n < 31; n += 1) {
            const res = await get("/api/users/search?q=user", world.viewer);
            expect(res.status).toBe(200);
            expect(res.headers["x-ratelimit-limit"]).toBeUndefined();
        }
    });

    it.each(["getMany", "get"] as const)("serves a 200 uncached when the provider throws on %s", async (method) => {
        const { owner, viewer } = await buildWorld();
        cache.failOn(method);

        const first = await get(`/api/users/${owner.id}`, viewer);
        expect(first.status).toBe(200);
        expect(xCache(first)).toBeUndefined();
        expect((await get(`/api/users/${owner.id}`, viewer)).status).toBe(200);
    });

    it("serves a 200 MISS every time when the provider throws on set", async () => {
        const { owner, viewer } = await buildWorld();
        cache.failOn("set");

        const first = await get(`/api/users/${owner.id}`, viewer);
        expect(first.status).toBe(200);
        expect(xCache(first)).toBe("MISS");
        await settle();

        expect(entries("user-profile")).toEqual([]);
        expect(xCache(await get(`/api/users/${owner.id}`, viewer))).toBe("MISS");
    });

    it("does not fail a mutation when the version bump throws", async () => {
        const { owner, viewer, postId } = await buildWorld();
        cache.failOn("increment");

        const profile = await t.request.patch("/api/users/me").set(owner.auth).send({ bio: "still saved" });
        expect(profile.status).toBe(200);
        expect((await t.db.user(owner.id))?.bio).toBe("still saved");

        expect((await t.request.patch(`/api/posts/${postId}`).set(owner.auth).send({ content: "saved too" })).status).toBe(200);
        expect((await t.request.delete(`/api/users/${owner.id}/follow`).set(viewer.auth)).status).toBe(200);
        await settle();
        expect((await Post.findById(postId).lean())?.content).toBe("saved too");
    });
});

describe("cache: never-cached routes", () => {
    const routes = routeTable(t.container).filter((route) => !route.cache);
    const cases = [
        ...routes.map((route) => ({ method: route.method, path: route.path })),
        { method: "GET", path: "/health" },
    ];

    it.each(cases)("$method $path sends no X-Cache header", async ({ method, path }) => {
        const world = await buildWorld();
        const url = fill(path, world);
        const verb = method.toLowerCase() as "get" | "post" | "patch" | "delete";

        const res = await t.request[verb](url).set(world.viewer.auth).send({});

        expect(res.status).toBeLessThan(500);
        expect(xCache(res)).toBeUndefined();
        await settle();
        expect(cache.keys().filter((key) => key.startsWith("cache:"))).toEqual([]);
    });
});
