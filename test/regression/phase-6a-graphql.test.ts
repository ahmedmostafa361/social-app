import { getIntrospectionQuery, parse, specifiedRules, validate } from "graphql";
import { Types } from "mongoose";
import { describe, expect, it, vi } from "vitest";
import { NotificationTargetType, NotificationType } from "../../src/modules/notification/enum/enum.js";
import { PostVisibility } from "../../src/modules/post/enum/enum.js";
import { FollowStatus } from "../../src/modules/user/enum/enum.js";
import { settle, useTestApp } from "../helpers/app.js";
import { expectGqlData, expectGqlError, GRAPHQL_RESPONSE_JSON, gql, gqlErrors, type GqlOptions } from "../helpers/graphql.js";
import { buildGraphQLSchema, graphqlContext, graphqlValidationRules, repositories } from "../helpers/internals.js";
import { countQueries } from "../helpers/queries.js";
import { createUser, seedBlock, seedFollow, seedFriends, signAccessToken, type TestUser } from "../helpers/users.js";

const t = useTestApp();
const { Post, Comment, Notification, User, Session } = t.db.models;

const q = (query: string, variables?: Record<string, unknown>, user?: TestUser | null, options?: GqlOptions) =>
    gql(t.request, query, variables, user, options);

const seedPost = async (owner: TestUser, visibility = PostVisibility.PUBLIC, extra: Record<string, unknown> = {}) =>
    String((await Post.create({ userId: owner.id, content: `post by ${owner.userName}`, visibility, ...extra }))._id);

const seedComment = async (
    author: TestUser,
    postId: string,
    extra: { parentId?: string; replyToUserId?: string; repliesCount?: number; content?: string } = {}
) =>
    String(
        (
            await Comment.create({
                postId,
                userId: author.id,
                content: extra.content ?? `comment by ${author.userName}`,
                ...(extra.parentId ? { parentId: extra.parentId } : {}),
                ...(extra.replyToUserId ? { replyToUserId: extra.replyToUserId } : {}),
                repliesCount: extra.repliesCount ?? 0,
            })
        )._id
    );

const seedNotification = async (recipient: TestUser, sender: TestUser | null, extra: Record<string, unknown> = {}) =>
    String(
        (
            await Notification.create({
                recipientId: recipient.id,
                senderId: sender?.id ?? null,
                type: NotificationType.COMMENT,
                targetType: NotificationTargetType.COMMENT,
                targetId: new Types.ObjectId(),
                postId: new Types.ObjectId(),
                ...extra,
            })
        )._id
    );

const CREATE_COMMENT = `mutation ($input: CreateCommentInput!) {
    createComment(input: $input) { id postId parentId content repliesCount replyTo { id userName } author { id userName } }
}`;

const createComment = async (user: TestUser, input: Record<string, unknown>) => {
    const data = expectGqlData(await q(CREATE_COMMENT, { input }, user));
    return data["createComment"] as { id: string; parentId: string | null; replyTo: { id: string } | null };
};

const snapshot = async (): Promise<string> =>
    JSON.stringify(
        await Promise.all([Post, Comment, Notification, User].map((model) => (model as typeof Post).find().sort({ _id: 1 }).lean()))
    );

const ids = (items: { id: string }[]): string[] => items.map((item) => item.id);

describe("graphql: transport and errors", () => {
    it("answers a POST without query with 400 BAD_REQUEST", async () => {
        const res = await t.request.post("/graphql").set("Content-Type", "application/json").send({});

        expect(res.status).toBe(400);
        expect(res.body.errors[0].message).toBe("Missing query");
        expect(res.body.errors[0].extensions).toMatchObject({ code: "BAD_REQUEST", status: 400 });
        expect(res.body.data).toBeUndefined();
    });

    it("answers malformed JSON with 400 INVALID_JSON in the errors[] shape with the correlation id", async () => {
        const res = await t.request
            .post("/graphql")
            .set("Content-Type", "application/json")
            .set("X-Correlation-ID", "corr-invalid-json-1")
            .send('{"query": ');

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
            errors: [
                {
                    message: "Request body is not valid JSON",
                    extensions: { code: "INVALID_JSON", status: 400, correlationId: "corr-invalid-json-1" },
                },
            ],
        });
    });

    it("does not mount GET /graphql", async () => {
        const res = await t.request.get("/graphql?query=%7B__typename%7D");

        expect(res.status).toBe(404);
        expect(res.body.code).toBe("ROUTE_NOT_FOUND");
    });

    it("refuses a content type other than application/json with 415 (no form posts)", async () => {
        const res = await t.request.post("/graphql").type("form").send({ query: "{ __typename }" });

        expect(res.status).toBe(415);
        expect(res.body.errors[0].extensions).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE", status: 415 });
    });

    it("answers a syntax error with GRAPHQL_PARSE_FAILED: 400 for graphql-response+json, 200 for application/json", async () => {
        const strict = await q("{ me { id ", undefined, null, { accept: GRAPHQL_RESPONSE_JSON });
        expectGqlError(strict, "GRAPHQL_PARSE_FAILED", { http: 400, status: 400 });
        expect(strict.headers["content-type"]).toContain(GRAPHQL_RESPONSE_JSON);
        expect(strict.body.data).toBeUndefined();

        const legacy = await q("{ me { id ");
        expectGqlError(legacy, "GRAPHQL_PARSE_FAILED", { http: 200, status: 400 });
        expect(legacy.body.data).toBeUndefined();
    });

    it("answers an unknown field with GRAPHQL_VALIDATION_FAILED", async () => {
        const strict = await q("{ me { nope } }", undefined, null, { accept: GRAPHQL_RESPONSE_JSON });
        expectGqlError(strict, "GRAPHQL_VALIDATION_FAILED", { http: 400, status: 400 });

        const legacy = await q("{ me { nope } }");
        expectGqlError(legacy, "GRAPHQL_VALIDATION_FAILED", { http: 200 });
        expect(legacy.body.data).toBeUndefined();
    });

    it("rejects depth 7 and accepts depth 5 (comments → items → replies → replyTo → userName)", async () => {
        const owner = await createUser();
        const postId = await seedPost(owner);

        const deep = await q(
            `query ($p: ID!) { comments(postId: $p) { items { replies { replies { replies { author { userName } } } } } } }`,
            { p: postId },
            null,
            { accept: GRAPHQL_RESPONSE_JSON }
        );
        const error = expectGqlError(deep, "GRAPHQL_VALIDATION_FAILED", { http: 400 });
        expect(error.message).toContain("too deep: 7 levels");

        const fine = await q(`query ($p: ID!) { comments(postId: $p) { items { replies { replyTo { userName } } } } }`, { p: postId });
        expect(expectGqlData(fine)["comments"]).toEqual({ items: [] });
    });

    it("follows fragments when measuring depth", async () => {
        const res = await q(
            `query ($p: ID!) { comments(postId: $p) { ...Items } }
             fragment Items on CommentPage { items { replies { ...Deep } } }
             fragment Deep on Comment { replies { replies { author { userName } } } }`,
            { p: new Types.ObjectId().toString() }
        );

        expect(gqlErrors(res)[0]?.message).toContain("too deep");
        expect(res.body.data).toBeUndefined();
    });

    it("rejects a literal limit above 50, and above 10 on Comment.replies", async () => {
        const page = await q(`{ userPosts(userId: "${new Types.ObjectId().toString()}", limit: 51) { items { id } } }`);
        expect(expectGqlError(page, "GRAPHQL_VALIDATION_FAILED").message).toBe("limit must be at most 50");

        const preview = await q(`{ comments(postId: "${new Types.ObjectId().toString()}") { items { replies(limit: 11) { id } } } }`);
        expect(expectGqlError(preview, "GRAPHQL_VALIDATION_FAILED").message).toBe("limit must be at most 10");
    });

    it("rejects a limit above 50 sent through variables with VALIDATION_ERROR path limit", async () => {
        const owner = await createUser();

        const res = await q(`query ($u: ID!, $l: Int) { userPosts(userId: $u, limit: $l) { items { id } } }`, { u: owner.id, l: 51 });

        const error = expectGqlError(res, "VALIDATION_ERROR", { status: 400, path: ["userPosts"] });
        expect(error.extensions.details?.["issues"][0].path).toBe("limit");
        expect(res.body.data).toEqual({ userPosts: null });
    });

    it("rejects more than 10 root fields and more than 200 fields per operation", async () => {
        const id = new Types.ObjectId().toString();
        const aliases = (n: number) => Array.from({ length: n }, (_, i) => `a${i}: post(id: "${id}") { id }`).join(" ");

        const tooMany = await q(`{ ${aliases(11)} }`);
        expect(expectGqlError(tooMany, "GRAPHQL_VALIDATION_FAILED").message).toBe("An operation can have at most 10 root fields");

        const ten = await q(`{ ${aliases(10)} }`);
        expect(gqlErrors(ten).every((error) => error.extensions.code === "POST_NOT_FOUND")).toBe(true);

        const fields = Array.from({ length: 50 }, (_, i) => `f${i}: id content isOwner commentsCount`).join(" ");
        const wide = await q(`{ post(id: "${id}") { ${fields} } }`);
        expect(expectGqlError(wide, "GRAPHQL_VALIDATION_FAILED").message).toBe("An operation can select at most 200 fields");
    });

    it("masks an unexpected resolver error as INTERNAL_ERROR without details or stack", async () => {
        const owner = await createUser();
        const postId = await seedPost(owner);
        vi.spyOn(repositories(t.container).posts, "findActive").mockRejectedValueOnce(new Error("secret mongo detail"));

        const res = await q(`query ($id: ID!) { post(id: $id) { id } }`, { id: postId }, null, {
            headers: { "X-Correlation-ID": "corr-internal-error-1" },
        });

        const error = expectGqlError(res, "INTERNAL_ERROR", { status: 500, path: ["post"] });
        expect(error.message).toBe("Something went wrong");
        expect(error.extensions).toEqual({ code: "INTERNAL_ERROR", status: 500, correlationId: "corr-internal-error-1" });
        expect(JSON.stringify(res.body)).not.toMatch(/secret mongo detail|stack/);
        expect(res.body.data).toEqual({ post: null });
    });

    it("keeps the other root fields when one fails", async () => {
        const me = await createUser();
        const other = await createUser();
        const hidden = await seedPost(other, PostVisibility.ONLY_ME);

        const res = await q(`query ($id: ID!) { me { userName } post(id: $id) { id } }`, { id: hidden }, me);

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({ me: { userName: me.userName }, post: null });
        expect(gqlErrors(res)).toHaveLength(1);
        expectGqlError(res, "POST_NOT_FOUND", { status: 404, path: ["post"] });
    });

    it("turns introspection off in production and keeps it in development", async () => {
        const schema = buildGraphQLSchema(t.container);
        const document = parse(getIntrospectionQuery());

        const production = validate(schema, document, [...specifiedRules, ...graphqlValidationRules(true)]);
        expect(production.length).toBeGreaterThan(0);
        expect(production[0]?.message).toContain("introspection");
        expect(validate(schema, document, [...specifiedRules, ...graphqlValidationRules(false)])).toEqual([]);

        const res = await q("{ __schema { queryType { name } } }");
        expect(expectGqlData(res)).toEqual({ __schema: { queryType: { name: "Query" } } });
    });

    it("is never cached and echoes the correlation id", async () => {
        const owner = await createUser();
        const postId = await seedPost(owner);

        const first = await q(`query ($id: ID!) { post(id: $id) { id } }`, { id: postId }, null, {
            headers: { "X-Correlation-ID": "corr-echo-0001" },
        });
        const second = await q(`query ($id: ID!) { post(id: $id) { id } }`, { id: postId });

        expect(expectGqlData(first)["post"].id).toBe(postId);
        expect(first.headers["x-correlation-id"]).toBe("corr-echo-0001");
        expect(first.headers["x-cache"]).toBeUndefined();
        expect(second.headers["x-cache"]).toBeUndefined();
        expect(t.fakes.cache.keys().filter((key) => key.startsWith("cache:"))).toEqual([]);
    });

    it("limits the endpoint to 300 requests per minute per IP with 429 and Retry-After", async () => {
        for (let batch = 0; batch < 6; batch += 1) {
            const results = await Promise.all(Array.from({ length: 50 }, () => q("{ __typename }")));
            expect(results.every((res) => res.status === 200)).toBe(true);
        }

        const res = await q("{ __typename }");

        expect(res.status).toBe(429);
        expect(res.headers["retry-after"]).toEqual(expect.any(String));
        expect(res.body.errors[0].extensions).toMatchObject({
            code: "RATE_LIMITED",
            status: 429,
            details: { retryAfterSeconds: expect.any(Number) },
        });
    });
});

describe("graphql: auth on every protected operation", () => {
    interface World {
        owner: TestUser;
        postId: string;
        commentId: string;
        notificationId: string;
    }

    const world = async (): Promise<World> => {
        const owner = await createUser();
        const other = await createUser();
        const postId = await seedPost(owner);
        const commentId = await seedComment(owner, postId);
        const notificationId = await seedNotification(owner, other);
        return { owner, postId, commentId, notificationId };
    };

    const PROTECTED: { field: string; query: (w: World) => string }[] = [
        { field: "me", query: () => `{ me { id } }` },
        { field: "feed", query: () => `{ feed { items { id } } }` },
        { field: "myPosts", query: () => `{ myPosts { items { id } } }` },
        { field: "notifications", query: () => `{ notifications { items { id } } }` },
        { field: "unseenNotificationsCount", query: () => `{ unseenNotificationsCount }` },
        { field: "createPost", query: () => `mutation { createPost(input: { content: "new" }) { id } }` },
        { field: "updatePost", query: (w) => `mutation { updatePost(id: "${w.postId}", input: { content: "changed" }) { id } }` },
        { field: "deletePost", query: (w) => `mutation { deletePost(id: "${w.postId}") }` },
        { field: "createComment", query: (w) => `mutation { createComment(input: { postId: "${w.postId}", content: "hi" }) { id } }` },
        { field: "updateComment", query: (w) => `mutation { updateComment(id: "${w.commentId}", input: { content: "changed" }) { id } }` },
        { field: "deleteComment", query: (w) => `mutation { deleteComment(id: "${w.commentId}") }` },
        { field: "markNotificationSeen", query: (w) => `mutation { markNotificationSeen(id: "${w.notificationId}") { id } }` },
        { field: "markAllNotificationsSeen", query: () => `mutation { markAllNotificationsSeen }` },
        { field: "deleteNotification", query: (w) => `mutation { deleteNotification(id: "${w.notificationId}") }` },
    ];

    it.each(PROTECTED)("$field without a token → UNAUTHENTICATED (HTTP 200, status 401) and writes nothing", async ({ field, query }) => {
        const w = await world();
        const before = await snapshot();

        const res = await q(query(w));

        expectGqlError(res, "UNAUTHENTICATED", { http: 200, status: 401, path: [field] });
        expect(res.body.data?.[field] ?? null).toBeNull();
        await settle();
        expect(await snapshot()).toBe(before);
        expect(t.fakes.push.sent).toHaveLength(0);
    });

    it("answers an expired token with HTTP 401 TOKEN_EXPIRED", async () => {
        const user = await createUser();
        const expired = signAccessToken(user.id, user.sessionId, -60);

        const res = await q("{ me { id } }", undefined, null, { headers: { Authorization: `Bearer ${expired}` } });

        expect(res.status).toBe(401);
        expect(res.body).toEqual({
            errors: [{ message: "Access token expired", extensions: { code: "TOKEN_EXPIRED", status: 401, correlationId: expect.any(String) } }],
        });
    });

    it("answers a revoked session with 401 SESSION_REVOKED and a deleted account with 401 ACCOUNT_NOT_FOUND", async () => {
        const revoked = await createUser();
        await Session.deleteOne({ _id: revoked.sessionId });
        expectGqlError(await q("{ me { id } }", undefined, revoked), "SESSION_REVOKED", { http: 401, status: 401 });

        const deleted = await createUser();
        await User.updateOne({ _id: deleted.id }, { $set: { isDeleted: true } });
        expectGqlError(await q("{ me { id } }", undefined, deleted), "ACCOUNT_NOT_FOUND", { http: 401, status: 401 });
    });

    it("rejects a garbage token on a public query with 401 instead of answering anonymously", async () => {
        const owner = await createUser();
        const postId = await seedPost(owner);
        const query = `query ($id: ID!) { post(id: $id) { id isOwner } }`;

        expect(expectGqlData(await q(query, { id: postId }))["post"]).toEqual({ id: postId, isOwner: false });

        const res = await q(query, { id: postId }, null, { headers: { Authorization: "Bearer not-a-jwt" } });
        expectGqlError(res, "INVALID_TOKEN", { http: 401, status: 401 });
        expect(res.body.data).toBeUndefined();
    });

    it("accepts the access cookie like the Bearer header", async () => {
        const user = await createUser();

        const res = await q("{ me { id userName email } }", undefined, null, {
            headers: { Cookie: `access_token=${user.accessToken}` },
        });

        expect(expectGqlData(res)["me"]).toEqual({ id: user.id, userName: user.userName, email: user.email });
    });
});

describe("graphql: ID validation runs before any query", () => {
    const BAD = "abc";
    const valid = new Types.ObjectId().toString();
    const CASES: { name: string; query: string; path: string; auth: boolean }[] = [
        { name: "user", query: `{ user(id: "${BAD}") { id } }`, path: "id", auth: false },
        { name: "post", query: `{ post(id: "${BAD}") { id } }`, path: "id", auth: false },
        { name: "userPosts", query: `{ userPosts(userId: "${BAD}") { items { id } } }`, path: "userId", auth: false },
        { name: "comments", query: `{ comments(postId: "${BAD}") { items { id } } }`, path: "postId", auth: false },
        { name: "replies", query: `{ replies(commentId: "${BAD}") { items { id } } }`, path: "commentId", auth: false },
        { name: "comment", query: `{ comment(id: "${BAD}") { id } }`, path: "id", auth: false },
        { name: "updatePost", query: `mutation { updatePost(id: "${BAD}", input: { content: "x" }) { id } }`, path: "id", auth: true },
        { name: "deletePost", query: `mutation { deletePost(id: "${BAD}") }`, path: "id", auth: true },
        { name: "createComment postId", query: `mutation { createComment(input: { postId: "${BAD}", content: "x" }) { id } }`, path: "postId", auth: true },
        {
            name: "createComment parentId",
            query: `mutation { createComment(input: { postId: "${valid}", parentId: "${BAD}", content: "x" }) { id } }`,
            path: "parentId",
            auth: true,
        },
        { name: "updateComment", query: `mutation { updateComment(id: "${BAD}", input: { content: "x" }) { id } }`, path: "id", auth: true },
        { name: "deleteComment", query: `mutation { deleteComment(id: "${BAD}") }`, path: "id", auth: true },
        { name: "markNotificationSeen", query: `mutation { markNotificationSeen(id: "${BAD}") { id } }`, path: "id", auth: true },
        { name: "deleteNotification", query: `mutation { deleteNotification(id: "${BAD}") }`, path: "id", auth: true },
        { name: "feed cursor", query: `{ feed(cursor: "!!not-a-cursor") { items { id } } }`, path: "cursor", auth: true },
        { name: "notifications cursor", query: `{ notifications(cursor: "bad") { items { id } } }`, path: "cursor", auth: true },
    ];

    it.each(CASES)("$name: VALIDATION_ERROR on $path with no DB query beyond auth", async ({ query, path, auth }) => {
        const user = auth ? await createUser() : null;
        await settle();

        const { result: res, queries } = await countQueries(() => q(query, undefined, user));

        const error = expectGqlError(res, "VALIDATION_ERROR", { status: 400 });
        expect(error.extensions.details?.["issues"][0].path).toBe(path);
        expect(queries.byCollection).toEqual(auth ? { sessions: 1, users: 1 } : {});
    });
});

describe("graphql: posts, feed and profiles", () => {
    const POST = `query ($id: ID!) { post(id: $id) { id content visibility isOwner author { id userName } } }`;

    it("createPost stores the post, bumps the author's posts version and maps the visibility enum", async () => {
        const me = await createUser();

        const res = await q(
            `mutation { createPost(input: { content: "  hello graphql  ", visibility: FOLLOWERS, allowsComments: false }) {
                id content visibility allowsComments isOwner commentsCount author { id userName } createdAt
            } }`,
            undefined,
            me
        );

        const post = expectGqlData(res)["createPost"];
        expect(post).toMatchObject({
            content: "hello graphql",
            visibility: "FOLLOWERS",
            allowsComments: false,
            isOwner: true,
            commentsCount: 0,
            author: { id: me.id, userName: me.userName },
        });
        expect(new Date(post.createdAt).toISOString()).toBe(post.createdAt);
        const stored = await Post.findById(post.id).lean();
        expect(stored).toMatchObject({ content: "hello graphql", visibility: PostVisibility.FOLLOWERS, allowsComments: false });
        expect(String(stored?.userId)).toBe(me.id);
        await vi.waitFor(() => expect(t.fakes.cache.value(`ver:posts:${me.id}`)).toBe("1"));
    });

    it("rejects an empty post with EMPTY_POST and stores nothing", async () => {
        const me = await createUser();

        expectGqlError(await q(`mutation { createPost(input: { content: "   " }) { id } }`, undefined, me), "EMPTY_POST", { status: 400 });
        expect(await Post.countDocuments()).toBe(0);
    });

    it("shares the create-post rate limit with REST: 29 REST + 1 GraphQL pass, the 31st is RATE_LIMITED", async () => {
        const me = await createUser();
        for (let n = 0; n < 29; n += 1) {
            expect((await t.request.post("/api/posts").set(me.auth).send({ content: `rest ${n}` })).status).toBe(201);
        }

        const thirtieth = await q(`mutation { createPost(input: { content: "graphql 30" }) { id } }`, undefined, me);
        expectGqlData(thirtieth);

        const blocked = await q(`mutation { createPost(input: { content: "graphql 31" }) { id } }`, undefined, me);
        const error = expectGqlError(blocked, "RATE_LIMITED", { status: 429, path: ["createPost"] });
        expect(error.extensions.details?.["retryAfterSeconds"]).toBeGreaterThan(0);
        expect(blocked.body.data).toBeNull();
        expect(await Post.countDocuments({ userId: me.id })).toBe(30);
        expect((await t.request.post("/api/posts").set(me.auth).send({ content: "rest 32" })).status).toBe(429);
    });

    it("updatePost: a non-owner gets NOT_POST_OWNER and the DB is unchanged; the owner edits", async () => {
        const owner = await createUser();
        const other = await createUser();
        const postId = await seedPost(owner);
        const mutation = `mutation ($id: ID!) { updatePost(id: $id, input: { content: "edited", visibility: ONLY_ME }) { id content visibility isEdited } }`;

        expectGqlError(await q(mutation, { id: postId }, other), "NOT_POST_OWNER", { status: 403 });
        expect((await Post.findById(postId).lean())?.content).toBe(`post by ${owner.userName}`);

        const res = await q(mutation, { id: postId }, owner);
        expect(expectGqlData(res)["updatePost"]).toEqual({ id: postId, content: "edited", visibility: "ONLY_ME", isEdited: true });
        expect(await Post.findById(postId).lean()).toMatchObject({ content: "edited", visibility: PostVisibility.ONLY_ME });

        expectGqlError(await q(`mutation ($id: ID!) { updatePost(id: $id, input: {}) { id } }`, { id: postId }, owner), "NOTHING_TO_UPDATE");
    });

    it("deletePost soft-deletes the post and its comments and removes their notifications", async () => {
        const owner = await createUser();
        const commenter = await createUser();
        const postId = await seedPost(owner);
        const top = await createComment(commenter, { postId, content: "top" });
        await createComment(owner, { postId, content: "reply", parentId: top.id });
        await vi.waitFor(async () => expect(await Notification.countDocuments({ postId })).toBe(2));

        expectGqlError(await q(`mutation ($id: ID!) { deletePost(id: $id) }`, { id: postId }, commenter), "NOT_POST_OWNER");
        const res = await q(`mutation ($id: ID!) { deletePost(id: $id) }`, { id: postId }, owner);

        expect(expectGqlData(res)).toEqual({ deletePost: true });
        expect((await Post.findById(postId).lean())?.isDeleted).toBe(true);
        expect(await Comment.countDocuments({ postId, isDeleted: false })).toBe(0);
        expect(await Comment.countDocuments({ postId, isDeleted: true })).toBe(2);
        expect(await Notification.countDocuments({ postId })).toBe(0);
        expectGqlError(await q(POST, { id: postId }, owner), "POST_NOT_FOUND");
    });

    it("post: only_me of someone else is POST_NOT_FOUND, followers-only is FOLLOWERS_ONLY_POST for a stranger and visible to a friend", async () => {
        const owner = await createUser();
        const stranger = await createUser();
        const friend = await createUser();
        await seedFriends(owner, friend);
        const hidden = await seedPost(owner, PostVisibility.ONLY_ME);
        const followersOnly = await seedPost(owner, PostVisibility.FOLLOWERS);

        expectGqlError(await q(POST, { id: hidden }, stranger), "POST_NOT_FOUND", { status: 404 });
        expectGqlError(await q(POST, { id: followersOnly }, stranger), "FOLLOWERS_ONLY_POST", { status: 403 });
        expectGqlError(await q(POST, { id: followersOnly }), "FOLLOWERS_ONLY_POST");
        expect(expectGqlData(await q(POST, { id: followersOnly }, friend))["post"]).toMatchObject({
            id: followersOnly,
            visibility: "FOLLOWERS",
            isOwner: false,
            author: { id: owner.id },
        });
        expect(expectGqlData(await q(POST, { id: hidden }, owner))["post"]).toMatchObject({ id: hidden, isOwner: true });
    });

    it("applies the block rules to posts, profiles and profile posts", async () => {
        const a = await createUser();
        const b = await createUser();
        const c = await createUser();
        const bPost = await seedPost(b);
        await seedBlock(b, a);
        await seedBlock(a, c);
        const profile = `query ($id: ID!) { user(id: $id) { id userName } }`;
        const posts = `query ($id: ID!) { userPosts(userId: $id) { items { id } } }`;

        expectGqlError(await q(POST, { id: bPost }, a), "POST_NOT_FOUND", { status: 404 });
        expectGqlError(await q(profile, { id: b.id }, a), "USER_NOT_FOUND", { status: 404 });
        expectGqlError(await q(posts, { id: b.id }, a), "USER_NOT_FOUND", { status: 404 });
        expectGqlError(await q(profile, { id: c.id }, a), "YOU_BLOCKED_USER", { status: 403 });
        expectGqlError(await q(posts, { id: c.id }, a), "YOU_BLOCKED_USER", { status: 403 });
        expectGqlError(
            await q(`query ($u: String!) { userByUserName(userName: $u) { id } }`, { u: b.userName }, a),
            "USER_NOT_FOUND"
        );
    });

    it("profiles carry relationship and friendship enums, and Profile.posts follows the userPosts rules", async () => {
        const me = await createUser();
        const priv = await createUser({ isPrivate: true });
        await seedFollow(me, priv);
        await seedFriends(me, priv);
        const visible = await seedPost(priv, PostVisibility.FOLLOWERS);
        await seedPost(priv, PostVisibility.ONLY_ME);
        const query = `query ($id: ID!) { user(id: $id) { id isPrivate relationship friendship followsYou canViewConnections joinedAt posts { items { id } pageInfo { total page limit totalPages hasNextPage } } } }`;

        const asFollower = expectGqlData(await q(query, { id: priv.id }, me))["user"];
        expect(asFollower).toMatchObject({
            id: priv.id,
            isPrivate: true,
            relationship: "FOLLOWING",
            friendship: "FRIENDS",
            followsYou: false,
            canViewConnections: true,
            posts: { items: [{ id: visible }], pageInfo: { total: 1, page: 1, limit: 20, totalPages: 1, hasNextPage: false } },
        });
        const userPosts = expectGqlData(await q(`query ($id: ID!) { userPosts(userId: $id) { items { id } } }`, { id: priv.id }, me));
        expect(userPosts["userPosts"].items).toEqual(asFollower.posts.items);

        const anonymous = await q(query, { id: priv.id });
        expectGqlError(anonymous, "PRIVATE_ACCOUNT", { status: 403, path: ["user", "posts"] });
        expectGqlError(await q(`query ($id: ID!) { userPosts(userId: $id) { items { id } } }`, { id: priv.id }), "PRIVATE_ACCOUNT");

        const self = expectGqlData(await q(`query ($id: ID!) { user(id: $id) { relationship friendship posts { pageInfo { total } } } }`, { id: me.id }, me));
        expect(self["user"]).toEqual({ relationship: "SELF", friendship: "NONE", posts: { pageInfo: { total: 0 } } });
    });

    it("me returns the account with settings and pending requests", async () => {
        const me = await createUser({ isPrivate: true, pushNotifications: false });
        const requester = await createUser();
        await seedFollow(requester, me, { status: FollowStatus.PENDING });

        const res = await q(`{ me { id userName email isVerified settings { isPrivate emailNotifications pushNotifications } pendingFollowRequests createdAt } }`, undefined, me);

        expect(expectGqlData(res)["me"]).toMatchObject({
            id: me.id,
            userName: me.userName,
            email: me.email,
            isVerified: true,
            settings: { isPrivate: true, emailNotifications: true, pushNotifications: false },
            pendingFollowRequests: 1,
        });
    });

    it("feed pages 25 posts as 10/10/5 in the REST order, and a new post doesn't shift page 2", async () => {
        const me = await createUser();
        const authors = [await createUser(), await createUser(), await createUser()];
        for (const author of authors) await seedFollow(me, author);
        for (let n = 0; n < 25; n += 1) await seedPost(authors[n % 3] as TestUser);
        const rest = await t.request.get("/api/feed?limit=50").set(me.auth);
        const restOrder = (rest.body.data as { _id: string }[]).map((post) => post._id);
        const page = `query ($c: String) { feed(cursor: $c, limit: 10) { items { id author { id } } nextCursor hasNextPage } }`;

        const first = expectGqlData(await q(page, { c: null }, me))["feed"];
        await seedPost(authors[0] as TestUser);
        const second = expectGqlData(await q(page, { c: first.nextCursor }, me))["feed"];
        const third = expectGqlData(await q(page, { c: second.nextCursor }, me))["feed"];

        expect([first.items.length, second.items.length, third.items.length]).toEqual([10, 10, 5]);
        expect([first.hasNextPage, second.hasNextPage, third.hasNextPage]).toEqual([true, true, false]);
        expect(third.nextCursor).toBeNull();
        const all = [...ids(first.items), ...ids(second.items), ...ids(third.items)];
        expect(new Set(all).size).toBe(25);
        expect(all).toEqual(restOrder);
    });

    it("feed hides blocked users' posts and others' only_me posts", async () => {
        const me = await createUser();
        const friend = await createUser();
        const blocked = await createUser();
        await seedFriends(me, friend);
        await seedFollow(me, blocked);
        const visible = await seedPost(friend, PostVisibility.FOLLOWERS);
        await seedPost(friend, PostVisibility.ONLY_ME);
        await seedPost(blocked);
        await seedBlock(blocked, me);

        const feed = expectGqlData(await q(`{ feed { items { id } } }`, undefined, me))["feed"];

        expect(ids(feed.items)).toEqual([visible]);
    });

    it("myPosts lists every visibility of my own posts", async () => {
        const me = await createUser();
        const created = [await seedPost(me), await seedPost(me, PostVisibility.FOLLOWERS), await seedPost(me, PostVisibility.ONLY_ME)];

        const res = expectGqlData(await q(`{ myPosts(limit: 2) { items { id isOwner } pageInfo { total totalPages hasNextPage } } }`, undefined, me));

        expect(res["myPosts"].items).toEqual([
            { id: created[2], isOwner: true },
            { id: created[1], isOwner: true },
        ]);
        expect(res["myPosts"].pageInfo).toEqual({ total: 3, totalPages: 2, hasNextPage: true });
    });
});

describe("graphql: comments and replies (requirement 4)", () => {
    it("createComment top-level stores it, bumps commentsCount and notifies the post owner", async () => {
        const owner = await createUser();
        const commenter = await createUser();
        const postId = await seedPost(owner);

        const comment = await createComment(commenter, { postId, content: "  first!  " });

        expect(comment).toMatchObject({ postId, parentId: null, content: "first!", repliesCount: 0, replyTo: null });
        const stored = await Comment.findById(comment.id).lean();
        expect(stored).toMatchObject({ content: "first!", isDeleted: false });
        expect(String(stored?.userId)).toBe(commenter.id);
        expect((await Post.findById(postId).lean())?.commentsCount).toBe(1);
        await vi.waitFor(async () => {
            const notification = await Notification.findOne({ type: NotificationType.COMMENT }).lean();
            expect(String(notification?.recipientId)).toBe(owner.id);
            expect(String(notification?.senderId)).toBe(commenter.id);
            expect(String(notification?.targetId)).toBe(comment.id);
        });
    });

    it("commenting on my own post creates no notification", async () => {
        const owner = await createUser();
        const postId = await seedPost(owner);

        await createComment(owner, { postId, content: "mine" });

        await settle(150);
        expect(await Notification.countDocuments()).toBe(0);
        expect((await Post.findById(postId).lean())?.commentsCount).toBe(1);
    });

    it("createComment with parentId replies; a reply to a reply attaches to the top level with replyTo", async () => {
        const owner = await createUser();
        const a = await createUser();
        const b = await createUser();
        const postId = await seedPost(owner);
        const top = await createComment(a, { postId, content: "top" });

        const reply = await createComment(b, { postId, content: "reply", parentId: top.id });
        expect(reply).toMatchObject({ parentId: top.id, replyTo: null });
        expect((await Comment.findById(top.id).lean())?.repliesCount).toBe(1);
        expect((await Post.findById(postId).lean())?.commentsCount).toBe(2);
        await vi.waitFor(async () => {
            const notification = await Notification.findOne({ type: NotificationType.REPLY }).lean();
            expect(String(notification?.recipientId)).toBe(a.id);
            expect(String(notification?.targetId)).toBe(reply.id);
        });

        const nested = await createComment(a, { postId, content: "reply to reply", parentId: reply.id });
        expect(nested).toMatchObject({ parentId: top.id, replyTo: { id: b.id } });
        expect((await Comment.findById(top.id).lean())?.repliesCount).toBe(2);
        expect((await Post.findById(postId).lean())?.commentsCount).toBe(3);
        await vi.waitFor(async () => {
            expect(await Notification.countDocuments({ type: NotificationType.REPLY, recipientId: b.id })).toBe(1);
        });
        await settle(100);
        expect(await Notification.countDocuments({ recipientId: owner.id, type: NotificationType.REPLY })).toBe(0);
    });

    it("a self-reply sends no notification", async () => {
        const owner = await createUser();
        const a = await createUser();
        const postId = await seedPost(owner);
        const top = await createComment(a, { postId, content: "top" });
        await vi.waitFor(async () => expect(await Notification.countDocuments({ type: NotificationType.COMMENT })).toBe(1));

        await createComment(a, { postId, content: "me again", parentId: top.id });

        await settle(150);
        expect(await Notification.countDocuments({ type: NotificationType.REPLY })).toBe(0);
    });

    it("rejects a parentId from another post with COMMENT_NOT_FOUND and writes nothing", async () => {
        const owner = await createUser();
        const a = await createUser();
        const postA = await seedPost(owner);
        const postB = await seedPost(owner);
        const parent = await seedComment(owner, postA);
        await settle();
        const before = await snapshot();

        const res = await q(CREATE_COMMENT, { input: { postId: postB, parentId: parent, content: "wrong post" } }, a);

        expectGqlError(res, "COMMENT_NOT_FOUND", { status: 404, path: ["createComment"] });
        await settle(100);
        expect(await snapshot()).toBe(before);
    });

    it("rejects an empty comment with EMPTY_COMMENT", async () => {
        const owner = await createUser();
        const postId = await seedPost(owner);

        expectGqlError(await q(CREATE_COMMENT, { input: { postId, content: "  " } }, owner), "EMPTY_COMMENT", { status: 400 });
        expect(await Comment.countDocuments()).toBe(0);
    });

    it("comments returns top-level only with nested reply previews; replies pages oldest first", async () => {
        const owner = await createUser();
        const a = await createUser();
        const postId = await seedPost(owner);
        const top = await createComment(a, { postId, content: "top" });
        const r1 = await createComment(owner, { postId, content: "r1", parentId: top.id });
        const r2 = await createComment(a, { postId, content: "r2", parentId: top.id });
        const r3 = await createComment(owner, { postId, content: "r3", parentId: r2.id });

        const list = expectGqlData(
            await q(
                `query ($p: ID!) { comments(postId: $p, sort: OLDEST) { items { id repliesCount replies(limit: 2) { id canDelete isOwner replies { id } } } pageInfo { total } } }`,
                { p: postId },
                owner
            )
        )["comments"];
        expect(list.pageInfo.total).toBe(1);
        expect(list.items).toEqual([
            {
                id: top.id,
                repliesCount: 3,
                replies: [
                    { id: r1.id, canDelete: true, isOwner: true, replies: [] },
                    { id: r2.id, canDelete: true, isOwner: false, replies: [] },
                ],
            },
        ]);

        const page = `query ($c: ID!, $page: Int) { replies(commentId: $c, page: $page, limit: 2) { items { id replyTo { id } } pageInfo { total totalPages hasNextPage } } }`;
        const first = expectGqlData(await q(page, { c: top.id, page: 1 }))["replies"];
        const second = expectGqlData(await q(page, { c: top.id, page: 2 }))["replies"];
        expect(ids(first.items)).toEqual([r1.id, r2.id]);
        expect(second.items).toEqual([{ id: r3.id, replyTo: { id: a.id } }]);
        expect(first.pageInfo).toEqual({ total: 3, totalPages: 2, hasNextPage: true });

        expectGqlError(await q(page, { c: r1.id, page: 1 }), "COMMENT_NOT_FOUND", { status: 404 });
        expect(expectGqlData(await q(`query ($id: ID!) { comment(id: $id) { id parentId } }`, { id: r1.id }))["comment"]).toEqual({
            id: r1.id,
            parentId: top.id,
        });
    });

    it("updateComment: a non-owner gets NOT_COMMENT_OWNER, the owner edits", async () => {
        const owner = await createUser();
        const a = await createUser();
        const postId = await seedPost(owner);
        const comment = await createComment(a, { postId, content: "original" });
        const mutation = `mutation ($id: ID!, $content: String) { updateComment(id: $id, input: { content: $content }) { id content isEdited editedAt } }`;

        expectGqlError(await q(mutation, { id: comment.id, content: "hacked" }, owner), "NOT_COMMENT_OWNER", { status: 403 });
        expect((await Comment.findById(comment.id).lean())?.content).toBe("original");

        const edited = expectGqlData(await q(mutation, { id: comment.id, content: "edited" }, a))["updateComment"];
        expect(edited).toMatchObject({ id: comment.id, content: "edited", isEdited: true });
        expect(edited.editedAt).toEqual(expect.any(String));
        expect((await Comment.findById(comment.id).lean())?.content).toBe("edited");

        expectGqlError(await q(mutation, { id: comment.id, content: null }, a), "NOTHING_TO_UPDATE", { status: 400 });
    });

    it("deleteComment: the post owner may delete, a third user may not, and a top-level delete cascades", async () => {
        const owner = await createUser();
        const a = await createUser();
        const b = await createUser();
        const third = await createUser();
        const postId = await seedPost(owner);
        const top = await createComment(a, { postId, content: "top" });
        const r1 = await createComment(b, { postId, content: "r1", parentId: top.id });
        const r2 = await createComment(owner, { postId, content: "r2", parentId: r1.id });
        const lone = await createComment(b, { postId, content: "lone" });
        await vi.waitFor(async () => expect(await Notification.countDocuments({ postId })).toBe(4));
        const mutation = `mutation ($id: ID!) { deleteComment(id: $id) }`;

        expectGqlError(await q(mutation, { id: top.id }, third), "CANNOT_DELETE_COMMENT", { status: 403 });
        expect((await Comment.findById(top.id).lean())?.isDeleted).toBe(false);

        expect(expectGqlData(await q(mutation, { id: lone.id }, owner))).toEqual({ deleteComment: true });
        expect((await Comment.findById(lone.id).lean())?.isDeleted).toBe(true);

        expect(expectGqlData(await q(mutation, { id: top.id }, owner))).toEqual({ deleteComment: true });
        for (const id of [top.id, r1.id, r2.id]) expect((await Comment.findById(id).lean())?.isDeleted).toBe(true);
        expect((await Post.findById(postId).lean())?.commentsCount).toBe(0);
        expect(await Notification.countDocuments({ postId })).toBe(0);
        expect(await Notification.countDocuments({ targetId: { $in: [top.id, r1.id, r2.id, lone.id] } })).toBe(0);
        expectGqlError(await q(`query ($id: ID!) { comment(id: $id) { id } }`, { id: r1.id }), "COMMENT_NOT_FOUND");
    });

    it("hides a blocked author's comments and replies, and nulls replyTo for a blocked user", async () => {
        const owner = await createUser();
        const viewer = await createUser();
        const a = await createUser();
        const x = await createUser();
        const postId = await seedPost(owner);
        await createComment(x, { postId, content: "by x" });
        const top = await createComment(a, { postId, content: "by a" });
        const xReply = await createComment(x, { postId, content: "x replies", parentId: top.id });
        const aReply = await createComment(a, { postId, content: "a answers x", parentId: xReply.id });
        await seedBlock(viewer, x);

        const list = expectGqlData(
            await q(
                `query ($p: ID!) { comments(postId: $p) { items { id author { id } replies { id replyTo { id } } } } }`,
                { p: postId },
                viewer
            )
        )["comments"];
        expect(list.items).toEqual([{ id: top.id, author: { id: a.id }, replies: [{ id: aReply.id, replyTo: null }] }]);

        const replies = expectGqlData(await q(`query ($c: ID!) { replies(commentId: $c) { items { id replyTo { id } } } }`, { c: top.id }, viewer));
        expect(replies["replies"].items).toEqual([{ id: aReply.id, replyTo: null }]);

        const asOther = expectGqlData(await q(`query ($c: ID!) { replies(commentId: $c) { items { id replyTo { id } } } }`, { c: top.id }, owner));
        expect(asOther["replies"].items).toEqual([
            { id: xReply.id, replyTo: null },
            { id: aReply.id, replyTo: { id: x.id } },
        ]);
    });
});

describe("graphql: notifications (requirement 5)", () => {
    const LIST = `query ($c: String, $l: Int) { notifications(cursor: $c, limit: $l) { items { id type isSeen createdAt targetType targetId postId sender { id userName } } nextCursor hasNextPage } }`;
    const COUNT = `{ unseenNotificationsCount }`;

    it("lists with isSeen, counts unseen, marks one and all seen, and deletes", async () => {
        const me = await createUser();
        const sender = await createUser();
        const stranger = await createUser();
        const first = await seedNotification(me, sender);
        const second = await seedNotification(me, sender, { type: NotificationType.REPLY });
        const foreign = await seedNotification(stranger, sender);

        const list = expectGqlData(await q(LIST, {}, me))["notifications"];
        expect(list.items).toHaveLength(2);
        expect(list.items[0]).toMatchObject({ id: second, type: "REPLY", isSeen: false, targetType: "COMMENT", sender: { id: sender.id } });
        expect(list.items[0].postId).toEqual(expect.any(String));
        expect(expectGqlData(await q(COUNT, undefined, me))).toEqual({ unseenNotificationsCount: 2 });

        const mark = await q(`mutation ($id: ID!) { markNotificationSeen(id: $id) { id isSeen } }`, { id: first }, me);
        expect(expectGqlData(mark)).toEqual({ markNotificationSeen: { id: first, isSeen: true } });
        expect((await Notification.findById(first).lean())?.isRead).toBe(true);
        expect(expectGqlData(await q(COUNT, undefined, me))).toEqual({ unseenNotificationsCount: 1 });

        const notMine = await q(`mutation ($id: ID!) { markNotificationSeen(id: $id) { id } }`, { id: foreign }, me);
        expectGqlError(notMine, "NOTIFICATION_NOT_FOUND", { status: 404 });
        expect((await Notification.findById(foreign).lean())?.isRead).toBe(false);

        expect(expectGqlData(await q(`mutation { markAllNotificationsSeen }`, undefined, me))).toEqual({ markAllNotificationsSeen: 1 });
        expect(await Notification.countDocuments({ recipientId: me.id, isRead: false })).toBe(0);
        expect((await Notification.findById(foreign).lean())?.isRead).toBe(false);
        expect(expectGqlData(await q(LIST, {}, me))["notifications"].items.map((item: { isSeen: boolean }) => item.isSeen)).toEqual([true, true]);

        expectGqlError(await q(`mutation ($id: ID!) { deleteNotification(id: $id) }`, { id: foreign }, me), "NOTIFICATION_NOT_FOUND");
        expect(expectGqlData(await q(`mutation ($id: ID!) { deleteNotification(id: $id) }`, { id: first }, me))).toEqual({ deleteNotification: true });
        expect(await Notification.findById(first).lean()).toBeNull();
        expect(await Notification.findById(foreign).lean()).not.toBeNull();
    });

    it("pages 25 notifications with the cursor as 10/10/5", async () => {
        const me = await createUser();
        const sender = await createUser();
        for (let n = 0; n < 25; n += 1) await seedNotification(me, sender, { createdAt: new Date(Date.now() - (25 - n) * 1000) });

        const first = expectGqlData(await q(LIST, { l: 10 }, me))["notifications"];
        const second = expectGqlData(await q(LIST, { l: 10, c: first.nextCursor }, me))["notifications"];
        const third = expectGqlData(await q(LIST, { l: 10, c: second.nextCursor }, me))["notifications"];

        expect([first.items.length, second.items.length, third.items.length]).toEqual([10, 10, 5]);
        expect(third).toMatchObject({ hasNextPage: false, nextCursor: null });
        const all = [...ids(first.items), ...ids(second.items), ...ids(third.items)];
        expect(new Set(all).size).toBe(25);
        const times = [...first.items, ...second.items, ...third.items].map((item: { createdAt: string }) => Date.parse(item.createdAt));
        expect(times).toEqual([...times].sort((x, y) => y - x));
    });

    it("hides a blocked sender's notifications from the list and the count", async () => {
        const me = await createUser();
        const friend = await createUser();
        const blocked = await createUser();
        const kept = await seedNotification(me, friend);
        await seedNotification(me, blocked);
        await seedBlock(me, blocked);

        expect(ids(expectGqlData(await q(LIST, {}, me))["notifications"].items)).toEqual([kept]);
        expect(expectGqlData(await q(COUNT, undefined, me))).toEqual({ unseenNotificationsCount: 1 });
    });

    it("a comment created over GraphQL shows up in the owner's notifications and disappears when it is deleted", async () => {
        const owner = await createUser();
        const a = await createUser();
        const postId = await seedPost(owner);
        const comment = await createComment(a, { postId, content: "hello" });
        await vi.waitFor(async () => expect(await Notification.countDocuments({ recipientId: owner.id })).toBe(1));

        const list = expectGqlData(await q(LIST, {}, owner))["notifications"];
        expect(list.items[0]).toMatchObject({ type: "COMMENT", targetId: comment.id, postId, isSeen: false, sender: { id: a.id } });

        expectGqlData(await q(`mutation ($id: ID!) { deleteComment(id: $id) }`, { id: comment.id }, a));
        expect(expectGqlData(await q(LIST, {}, owner))["notifications"].items).toEqual([]);
        expect(await Notification.countDocuments({ recipientId: owner.id })).toBe(0);
    });
});

describe("graphql: no N+1", () => {
    it("feed loads the authors of a page with a constant number of users queries", async () => {
        const measure = async (posts: number) => {
            await t.db.clear();
            const me = await createUser();
            const authors = await Promise.all(Array.from({ length: 5 }, () => createUser()));
            for (const author of authors) await seedFollow(me, author);
            for (let n = 0; n < posts; n += 1) await seedPost(authors[n % 5] as TestUser);
            await settle();
            const { result, queries } = await countQueries(() => q(`{ feed(limit: 20) { items { id author { userName } } } }`, undefined, me));
            expect(expectGqlData(result)["feed"].items).toHaveLength(posts);
            return queries;
        };

        const small = await measure(2);
        const large = await measure(20);

        expect(large.count("users")).toBe(small.count("users"));
        expect(large.count("posts")).toBe(1);
        expect(large.total).toBe(small.total);
    });

    it("comments with nested replies run one replies aggregate and constant user lookups", async () => {
        const measure = async (count: number) => {
            await t.db.clear();
            const owner = await createUser();
            const viewer = await createUser();
            const people = await Promise.all(Array.from({ length: 5 }, () => createUser()));
            const postId = await seedPost(owner);
            for (let n = 0; n < count; n += 1) {
                const top = await seedComment(people[n % 5] as TestUser, postId, { repliesCount: 3 });
                for (let r = 0; r < 3; r += 1) {
                    await seedComment(people[(n + r + 1) % 5] as TestUser, postId, {
                        parentId: top,
                        replyToUserId: (people[(n + r) % 5] as TestUser).id,
                    });
                }
            }
            await settle();
            const { result, queries } = await countQueries(() =>
                q(
                    `query ($p: ID!) { comments(postId: $p, limit: 20) { items { author { userName } replyTo { userName } replies(limit: 3) { author { userName } replyTo { userName } } } } }`,
                    { p: postId },
                    viewer
                )
            );
            const items = expectGqlData(result)["comments"].items as { replies: { replyTo: unknown }[] }[];
            expect(items).toHaveLength(count);
            expect(items.every((item) => item.replies.length === 3 && item.replies.every((reply) => reply.replyTo))).toBe(true);
            return queries;
        };

        const small = await measure(5);
        const large = await measure(20);

        expect(large.count("comments", "aggregate")).toBe(1);
        expect(large.count("users")).toBe(small.count("users"));
        expect(large.total).toBe(small.total);
    });

    it("notifications load 20 senders with one users query", async () => {
        const measure = async (senders: number) => {
            await t.db.clear();
            const me = await createUser();
            const people = await Promise.all(Array.from({ length: senders }, () => createUser()));
            for (const person of people) await seedNotification(me, person);
            await settle();
            const { result, queries } = await countQueries(() =>
                q(`{ notifications(limit: 20) { items { sender { userName } } } }`, undefined, me)
            );
            expect(expectGqlData(result)["notifications"].items).toHaveLength(senders);
            return queries;
        };

        const small = await measure(2);
        const large = await measure(20);

        expect(large.count("users")).toBe(2);
        expect(large.total).toBe(small.total);
    });

    it("the publicUser loader batches ids into one users query and returns null for inactive users", async () => {
        const a = await createUser();
        const b = await createUser();
        const gone = await createUser({ isDeleted: true });
        const ctx = await graphqlContext(t.container);
        await settle();

        const { result, queries } = await countQueries(() =>
            Promise.all([a.id, b.id, gone.id, a.id].map((id) => ctx.loaders.publicUser.load(id)))
        );

        expect(result.map((user) => user?.userName ?? null)).toEqual([a.userName, b.userName, null, a.userName]);
        expect(queries.byCollection).toEqual({ users: 1 });
    });
});
