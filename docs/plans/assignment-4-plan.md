# Assignment 4 Plan: GraphQL and Socket.io

Status: planning only. No code has been changed. Every path is relative to the repo root.

---

## 1. Audit: requirements 4 and 5

### 1.1 Comments and replies (requirement 4): all rules exist in REST

| Requirement | Today | GraphQL needs on top |
| --- | --- | --- |
| Create with postId, content, optional parentId | Two REST calls: `POST /posts/:postId/comments` → `CommentService.create`, `POST /comments/:commentId/replies` → `CommentService.reply`. A reply to a reply attaches to the top-level comment and sets `replyToUserId`. Both run in a transaction and update `commentsCount`/`repliesCount` through `flooredIncrement`. | One `createComment(input: { postId, content, parentId? })`. With `parentId` it calls `reply`. `reply` derives the post from the parent, so a `parentId` from another post would be accepted silently. **Add an optional `expectedPostId` to `CommentService.reply`**: if the parent's `postId` differs, throw 404 `COMMENT_NOT_FOUND` before any write. Text only (`file` = `undefined`). Empty text gives the existing 400 `EMPTY_COMMENT`. |
| Read top-level comments, then the replies of a comment | `CommentService.listByPost` (page-based, `sort` newest/oldest, top-level only, blocked authors filtered) and `listReplies` (page-based, oldest first, a reply id gives 404). `getById`. | Thin resolvers, plus the nested `Comment.replies(limit)` preview, which needs a batched service method (see 4.3). |
| Update (owner only) | `CommentService.update` → 403 `NOT_COMMENT_OWNER`, 400 `NOTHING_TO_UPDATE` / `EMPTY_COMMENT`. | Resolver only. `removeAttachment` is allowed (it uploads nothing). |
| Delete with cascade (comment owner or post owner) | `CommentService.delete`: soft-deletes the replies in the same transaction, post count `-(1+n)`, S3 cleanup, `removeForComments`. 403 `CANNOT_DELETE_COMMENT`. | Resolver only. |

### 1.2 Notifications (requirement 5): all rules exist in REST

| Requirement | Today | GraphQL needs on top |
| --- | --- | --- |
| Auto-created on comment and reply, never to yourself | `CommentService.create/reply` → `notifyInBackground` (COMMENT to the post owner, REPLY to the replied-to author). `NotificationService.notify` drops sender == recipient and block pairs. | Nothing. |
| List + count of unseen | `list` (cursor-based, blocked senders hidden), `unreadCount` (blocked senders excluded). | `isSeen` mapped from `isRead` (decision 7). REST unchanged. |
| Mark one seen / all seen | `markRead` (404 `NOTIFICATION_NOT_FOUND` when it's missing or not yours), `markAllRead` (`{ updated }`). | Resolvers. |
| Delete manually | `delete` (404 when missing or not yours). | Resolver. |
| Auto-delete when the comment is deleted | `CommentService.delete` → `removeForComments([comment, ...replies])`. A post delete → `removeForPost`. | Nothing. Covered again by a GraphQL test. |

### 1.3 Existing problems found during the audit (fixed in phase 1)

1. `README.md` (Notifications) says the produced types are `FOLLOW, FOLLOW_REQUEST, FOLLOW_ACCEPTED, COMMENT, NEW_LOGIN`. `REPLY`, `FRIEND_REQUEST` and `FRIEND_ACCEPTED` are missing. Doc fix.
2. `CommentService.reply` doesn't check that the parent belongs to the post the client thinks it does. REST never sends a postId, so it isn't a REST bug, but the GraphQL input has both fields (fixed through `expectedPostId`, see 1.1).
3. `server.ts` shutdown: `server.close()` waits for every connection. Once Socket.io is attached, open websocket connections never go idle, so shutdown would always end at the 10s hard exit. Handled by the new shutdown order (section 6.4).

### 1.4 What needs refactoring so the new code reuses the old (no behavior change)

| File | Change | Why |
| --- | --- | --- |
| `src/lib/middleware/auth.guard.ts` | Export `extractAccessToken(req)`. Make the private `resolveUser` a public `authenticate(token): Promise<AuthSession>` where `AuthSession = { user: AuthUser; expiresAt: Date }` (the JWT `exp`). Add `isSessionActive(user: AuthUser): Promise<boolean>`. `required`/`optional` call `authenticate(...).user`. | GraphQL context and the socket middleware reuse the exact AuthGuard checks (JWT type, session active, account active) without copying them. |
| `src/lib/middleware/rate-limit.ts` | Pull the counting core out of `limit()` into `consume(options, identity): Promise<RateLimitResult \| null>` (`null` = cache not ready or Redis error, fail open) and `assertWithin(options, identity): Promise<void>` (throws the same 429 `RATE_LIMITED` with `details.retryAfterSeconds`). `limit()` becomes a wrapper around `consume`. | GraphQL mutations and socket events use the same Redis logic and the same buckets as REST. |
| `src/lib/errors/error.handler.ts` | Export `normalizeError`. | The GraphQL error formatter and the socket ack use the REST error mapping (AppError, ZodError, CastError, 11000, …) without copying it. |
| `src/lib/utils/cursor.ts` | `cursorFilter(cursor, field = "createdAt")` and `buildCursorPage(rows, limit, dateOf = (row) => row.createdAt)`. Defaults keep every current caller unchanged. | Conversations are paged by `lastMessageAt`. |

---

## 2. GraphQL design

### 2.1 Mounting and handler

- `src/graphql/graphql.ts` exports `buildGraphQLSchema(container)` (it merges the per-feature `typeDefs` and `build<Feature>Resolvers(container)` with `makeExecutableSchema` from `@graphql-tools/schema`) and `buildGraphQLHandler(container): RequestHandler` (`createHandler` from `graphql-http/lib/use/express`).
- `app.ts`: `app.post("/graphql", graphqlLimit, buildGraphQLHandler(container))`, mounted before `/api`, followed by `app.use("/graphql", graphqlErrorHandler)`. That handler turns Express-level errors on this path (bad JSON, body too large, endpoint rate limit) into `{ errors: [{ message, extensions: { code, status, correlationId } }] }` with the same HTTP status. GET `/graphql` is not mounted and falls through to `ROUTE_NOT_FOUND`.
- `graphqlLimit` = `RateLimiter.limit({ name: "graphql", windowSeconds: 60, max: 300 })`. The identity is the IP, because the user is only known inside the context.
- The body is already parsed by `express.json({ limit: "100kb" })`. graphql-http reads `req.body` when it's present. graphql-http only accepts `application/json` on POST, so cookie auth can't be abused by a plain HTML form (CSRF): a form can't send that content type without a CORS preflight.
- The resolver factories follow the route pattern: `buildPostResolvers(container)` resolves the services from the container that's passed in, and never imports `container`.
- **Never cached**: the response cache is not used. Mutations go through the same services, so they bump the same version keys as REST, and REST caches stay correct.
- **Introspection**: disabled in production (`NoSchemaIntrospectionCustomRule` from `graphql` when `env.isProduction`).

### 2.2 How "resolvers delegate to repositories" maps to this codebase

The assignment says resolvers delegate to repositories. Here the layer that owns the rules is the **service**. Privacy, visibility, block rules, transactions, counters, S3 cleanup, cache bumps and notifications all live there, and the repositories are only Mongoose calls. If a resolver called a repository, it would bypass all of that and copy it (visibility, blocks), so the GraphQL API and REST would drift apart. So: **resolver → existing service → repository → model**, the same chain as **route → controller → service**. A resolver does what a controller does: validate the arguments with zod, read the viewer from the context, call one service method, and shape the result. The only data access in `src/graphql/` is the DataLoaders, and those also call service or mapper methods, never Mongoose.

### 2.3 Context and auth

`GraphQLContextFactory` (`src/graphql/context.ts`, `@injectable()`, token `utils.GraphQLContext`) gets `AuthGuard`, `UserRepository`, `UserMapper` and `CommentService` injected. It builds:

```ts
export interface GraphQLContext {
    viewer: AuthUser | null;
    correlationId: string;
    loaders: Loaders;   // new per request, see 2.6
}
```

- graphql-http's `context(req)` gets the Express request through `req.raw`. The token comes from `extractAccessToken(req.raw)`: the Bearer header first, then the `accessToken` cookie, exactly like REST.
- No token → `viewer: null`. Public queries run, and protected resolvers throw through `requireAuth`.
- A token that's present but invalid → `AuthGuard.authenticate` throws (`TOKEN_EXPIRED`, `INVALID_TOKEN`, `SESSION_REVOKED`, `ACCOUNT_NOT_FOUND`). The context returns a graphql-http `Response` tuple: HTTP **401**, body `{ errors: [{ message, extensions: { code, status: 401, correlationId } }] }`. This matches REST's `optional` guard, which also rejects a bad token instead of ignoring it, so the client knows it has to refresh.
- `src/graphql/auth.ts`: `requireAuth(ctx): AuthUser`. Without a viewer it throws `new AppError("Authentication required", 401, { code: "UNAUTHENTICATED" })`. Every protected resolver calls it as its first line.

### 2.4 Errors and HTTP status

`src/graphql/errors.ts` → `formatGraphQLError(error, correlationId)`, used through graphql-http's `formatError` option. Phase 1 step 1 checks that the installed graphql-http version has it. If it doesn't, the same function runs in `onOperation` over `result.errors`.

| Source | `extensions` | Message | Logged |
| --- | --- | --- | --- |
| `AppError` (from services, `requireAuth`, rate limit) | `{ code, status, details?, correlationId }` | as is | warn if status < 500 |
| `ZodError` / `zodToAppError` | `code: "VALIDATION_ERROR", status: 400, details: { issues: [{ path, message }] }` | joined issues | warn |
| Mongo/Mongoose errors | through `normalizeError` (`INVALID_ID`, `DUPLICATE_KEY`, …) | as REST | warn |
| No viewer on a protected field | `code: "UNAUTHENTICATED", status: 401` | "Authentication required" | warn |
| GraphQL syntax/validation (incl. depth, list cap) | `code: "GRAPHQL_PARSE_FAILED"` / `"GRAPHQL_VALIDATION_FAILED"`, `status: 400` | graphql-js message | no |
| Anything else | `code: "INTERNAL_ERROR", status: 500` | **"Something went wrong"** (masked, never `details` or stack) | error, with stack and correlationId |

**HTTP status with graphql-http:**

| Case | HTTP |
| --- | --- |
| Malformed JSON, body too large, missing `query` | 400 / 413 (our `graphqlErrorHandler` or graphql-http) |
| Parse or validation error (depth, list cap, unknown field) | 400 with `Accept: application/graphql-response+json`. With `Accept: application/json`, graphql-http follows the GraphQL-over-HTTP spec (phase 1 tests pin the observed behavior) |
| Invalid, expired or revoked token | 401 (from the context) |
| Endpoint rate limit | 429 + `Retry-After` |
| Resolver errors (`UNAUTHENTICATED`, `POST_NOT_FOUND`, `RATE_LIMITED`, …) | **200**, `data` with nulls + `errors[]`. The REST-equivalent status is in `extensions.status`. This is the standard GraphQL behavior: one request can have several root fields, and one failing must not erase the others. |

Root **query** fields are nullable, so one failing root field doesn't null the whole `data`. Mutations return non-null payloads.

### 2.5 Input validation

- `src/graphql/validation.ts`: `parseArgs(schema, args)` turns explicit `null`s into `undefined` (GraphQL sends `null` for an omitted nullable argument when a variable is null, and zod's `.optional()` rejects `null`), runs `safeParse`, and throws `zodToAppError`. It is the **first line of every resolver that takes arguments**, so every ID goes through `objectIdSchema` before any DB call, and a bad ID is a 400 `VALIDATION_ERROR` with `details.issues[0].path` = the argument name (e.g. `postId`).
- Schemas: reuse what exists (`createPostSchema`, `updatePostSchema`, `paginationSchema`, `cursorPaginationSchema`, `listCommentsSchema`, `listRepliesSchema`, `updateCommentSchema`, `userNameSchema`, `objectIdSchema`). The new ones go in the module dto files:
  - `comment.dto.ts`: `createCommentInputSchema = createCommentSchema.extend({ postId: objectIdSchema("post id"), parentId: objectIdSchema("comment id").optional() })`, `replyPreviewSchema = z.object({ limit: z.number().int().min(1).max(10).default(3) })`.
  - `message.dto.ts`: see 5.4.
  - `user.dto.ts`, `post.dto.ts`, `notification.dto.ts`: id-argument objects (`{ userId }`, `{ postId }`, `{ notificationId }`) that reuse the existing params schemas where they exist.
- GraphQL enums are mapped to internal values with enum resolvers (`PostVisibility.PUBLIC → "public"`), so zod sees the same values as REST.

### 2.6 DataLoaders (per request, built in the context)

| Loader | Key → value | Batch call (one per tick) | Used by |
| --- | --- | --- | --- |
| `publicUser` | userId → `PublicUser \| null` | `UserRepository.findPublicByIds` + `UserMapper.toPublicUsers` (active and verified only, signed URLs) | `Message.sender`, `Message.receiver`, `Conversation.partner` |
| `replyPreview` | `{ parentId, postOwnerId, limit }` (cache key `parentId:limit`) → `CommentView[]` | **new** `CommentService.previewReplies(viewerId, parents, limit)`: blocked ids once, **one** aggregate (`CommentRepository.firstRepliesFor(parentIds, limit, excludeUserIds)`: `$match parentId $in, isDeleted false, userId $nin` → `$sort { parentId, createdAt: 1, _id: 1 }` → `$group { $firstN }`, which uses the `{ parentId, isDeleted, createdAt, _id }` index), then one `toViews` for all of them (one `$in` for the people). | `Comment.replies(limit)` |

`Post.author`, `Comment.author`, `Comment.replyTo` and `Notification.sender` already come from the service views, built with **one** `$in` per list (see `FeedService.list`, `CommentService.toViews`, `NotificationService.list`). The resolvers use those values (see section 10, disagreement 1). The N+1 tests cover all of them.

`Comment.replies` on a reply returns `[]` with no query (replies have no replies). A parent is only ever a `CommentView` that a service already returned after checking the post's visibility, so the preview doesn't run `getViewablePost` again.

### 2.7 Query limits (validation rules passed to graphql-http)

`src/graphql/rules.ts`, no new dependency:
- `depthLimitRule(6)`: the deepest legitimate query is 5 levels (`comments → items → replies → replyTo → userName`, `user → posts → items → author → userName`, `conversations → items → lastMessage → sender → userName`). Fragments and inline fragments are followed. Introspection fields (`__schema`, `__type`) are skipped in dev; in production introspection is off.
- `listLimitRule`: a literal `limit` argument above 50 (above 10 on `Comment.replies`) fails validation (400). Limits sent through **variables** can't be seen at validation time (graphql-js validates without variables), so the zod schemas in the resolvers cap them too (max 50 → 400 `VALIDATION_ERROR`). Both layers are tested.
- `operationSizeRule`: at most 10 root fields and 200 fields per operation (alias amplification, e.g. `a1: feed … a50: feed`).

### 2.8 Rate limits on mutations

The same names, windows and identities as REST, so REST and GraphQL share one bucket:
- `createPost` → `assertWithin({ name: "create-post", windowSeconds: 3600, max: 30 }, "user:<id>")`
- `createComment` → `create-comment`, 3600s, 120.

Fail open when Redis is down, like REST.

---

## 3. Full SDL

The files are split per feature (`src/graphql/<feature>/<feature>.type.ts`). Shown here as one schema. **Auth**: `public` = works without a viewer (a viewer changes what's visible); `required` = `UNAUTHENTICATED` without one. Every operation can also return `INTERNAL_ERROR`, and the token errors (`TOKEN_EXPIRED`, `INVALID_TOKEN`, `SESSION_REVOKED`, `ACCOUNT_NOT_FOUND`) come back as HTTP 401 when a bad token is sent. Neither is repeated in the table below.

```graphql
# src/graphql/common.type.ts
scalar DateTime                       # ISO-8601 string, GraphQLScalarType in common.type.ts

type PageInfo {                        # page-based, same as REST Pagination
  page: Int!
  limit: Int!
  total: Int!
  totalPages: Int!
  hasNextPage: Boolean!
}

type Query
type Mutation

# src/graphql/user/user.type.ts
enum RelationshipStatus { NONE SELF FOLLOWING REQUESTED }
enum FriendshipStatus { NONE REQUEST_SENT REQUEST_RECEIVED FRIENDS BLOCKED }

type PublicUser {
  id: ID!
  userName: String!
  bio: String!
  profilePicture: String               # signed URL, 2h
  isPrivate: Boolean!
  followersCount: Int!
  followingCount: Int!
}

type Profile {
  id: ID!
  userName: String!
  bio: String!
  profilePicture: String
  isPrivate: Boolean!
  followersCount: Int!
  followingCount: Int!
  joinedAt: DateTime!
  relationship: RelationshipStatus!
  friendship: FriendshipStatus!
  followsYou: Boolean!
  canViewConnections: Boolean!
  posts(page: Int = 1, limit: Int = 20): PostPage!   # PostService.listOfUser, same rules as userPosts
}

type UserSettings { isPrivate: Boolean! emailNotifications: Boolean! pushNotifications: Boolean! }

type Me {
  id: ID!
  userName: String!
  email: String!
  bio: String!
  profilePicture: String
  isVerified: Boolean!
  settings: UserSettings!
  followersCount: Int!
  followingCount: Int!
  pendingFollowRequests: Int!
  createdAt: DateTime!
}

extend type Query {
  me: Me                                               # required  → UserService.getMe
  user(id: ID!): Profile                               # public    → UserService.getProfileById
  userByUserName(userName: String!): Profile           # public    → UserService.getProfileByUserName
}

# src/graphql/post/post.type.ts
enum PostVisibility { PUBLIC FOLLOWERS ONLY_ME }
enum MediaKind { IMAGE VIDEO }

type Attachment { id: ID! url: String type: MediaKind! mimeType: String! size: Int! }

type Post {
  id: ID!
  content: String!
  attachments: [Attachment!]!
  visibility: PostVisibility!
  allowsComments: Boolean!
  commentsCount: Int!
  reactionsCount: Int!
  author: PublicUser!
  isOwner: Boolean!
  isEdited: Boolean!
  editedAt: DateTime
  createdAt: DateTime!
  updatedAt: DateTime!
}

type PostPage { items: [Post!]! pageInfo: PageInfo! }
type PostCursorPage { items: [Post!]! nextCursor: String hasNextPage: Boolean! }

input CreatePostInput {
  content: String!
  visibility: PostVisibility = PUBLIC
  allowsComments: Boolean = true
}

input UpdatePostInput {
  content: String
  visibility: PostVisibility
  allowsComments: Boolean
}

extend type Query {
  post(id: ID!): Post                                              # public   → PostService.getById
  feed(cursor: String, limit: Int = 20): PostCursorPage            # required → FeedService.list
  userPosts(userId: ID!, page: Int = 1, limit: Int = 20): PostPage # public   → PostService.listOfUser
  myPosts(page: Int = 1, limit: Int = 20): PostPage                # required → PostService.listMine
}

extend type Mutation {
  createPost(input: CreatePostInput!): Post!                       # required → PostService.create(userId, dto, [])
  updatePost(id: ID!, input: UpdatePostInput!): Post!              # required → PostService.update(userId, id, dto, [])
  deletePost(id: ID!): Boolean!                                    # required → PostService.delete
}

# src/graphql/comment/comment.type.ts
enum CommentSort { NEWEST OLDEST }

type CommentAttachment { id: ID! url: String type: MediaKind! mimeType: String! size: Int! }

type Comment {
  id: ID!
  postId: ID!
  parentId: ID
  content: String!
  attachment: CommentAttachment
  author: PublicUser                    # null when the author is no longer active
  replyTo: PublicUser                   # null for top-level, or when the replied-to user is hidden by a block
  repliesCount: Int!
  replies(limit: Int = 3): [Comment!]!  # oldest first, max 10, top-level only, DataLoader
  isOwner: Boolean!
  canDelete: Boolean!
  isEdited: Boolean!
  editedAt: DateTime
  createdAt: DateTime!
  updatedAt: DateTime!
}

type CommentPage { items: [Comment!]! pageInfo: PageInfo! }

input CreateCommentInput { postId: ID! content: String! parentId: ID }
input UpdateCommentInput { content: String removeAttachment: Boolean }

extend type Query {
  comments(postId: ID!, page: Int = 1, limit: Int = 20, sort: CommentSort = NEWEST): CommentPage  # public → listByPost
  replies(commentId: ID!, page: Int = 1, limit: Int = 20): CommentPage                            # public → listReplies
  comment(id: ID!): Comment                                                                       # public → getById
}

extend type Mutation {
  createComment(input: CreateCommentInput!): Comment!          # required → create, or reply(…, { expectedPostId })
  updateComment(id: ID!, input: UpdateCommentInput!): Comment! # required → update(userId, id, dto, undefined)
  deleteComment(id: ID!): Boolean!                             # required → delete
}

# src/graphql/notification/notification.type.ts
enum NotificationType { FOLLOW FOLLOW_REQUEST FOLLOW_ACCEPTED FRIEND_REQUEST FRIEND_ACCEPTED COMMENT REPLY NEW_LOGIN }
enum NotificationTargetType { USER POST COMMENT SESSION }

type Notification {
  id: ID!
  type: NotificationType!
  isSeen: Boolean!                       # stored isRead
  createdAt: DateTime!
  sender: PublicUser
  targetType: NotificationTargetType!
  targetId: ID!
  postId: ID
}

type NotificationCursorPage { items: [Notification!]! nextCursor: String hasNextPage: Boolean! }
type MarkSeenResult { id: ID! isSeen: Boolean! }

extend type Query {
  notifications(cursor: String, limit: Int = 20): NotificationCursorPage  # required → list
  unseenNotificationsCount: Int                                           # required → unreadCount
}

extend type Mutation {
  markNotificationSeen(id: ID!): MarkSeenResult!   # required → markRead
  markAllNotificationsSeen: Int!                   # required → markAllRead().updated
  deleteNotification(id: ID!): Boolean!            # required → delete
}

# src/graphql/message/message.type.ts   (phase 2)
type Message {
  id: ID!
  content: String!
  createdAt: DateTime!
  readAt: DateTime
  clientMessageId: String
  isMine: Boolean!
  sender: PublicUser                     # DataLoader publicUser
  receiver: PublicUser                   # DataLoader publicUser
}

type LastMessage { id: ID! content: String! createdAt: DateTime! isMine: Boolean! }

type Conversation {
  id: ID!                                # the partner's id (one conversation per pair)
  partner: PublicUser                    # DataLoader publicUser
  lastMessage: LastMessage!
  unreadCount: Int!
  updatedAt: DateTime!                   # lastMessageAt
}

type MessageCursorPage { items: [Message!]! nextCursor: String hasNextPage: Boolean! }
type ConversationCursorPage { items: [Conversation!]! nextCursor: String hasNextPage: Boolean! }

extend type Query {
  messages(withUserId: ID!, cursor: String, limit: Int = 30): MessageCursorPage   # required → MessageService.history
  conversations(cursor: String, limit: Int = 20): ConversationCursorPage           # required → MessageService.conversations
}

extend type Mutation {
  markConversationRead(withUserId: ID!): Int!     # required → MessageService.markRead, returns updated count
}
```

### 3.1 Error codes per operation

Every operation that takes an ID or a limit/page/cursor can also return `VALIDATION_ERROR`.

| Operation | Auth | Possible codes |
| --- | --- | --- |
| `me` | required | `UNAUTHENTICATED`, `USER_NOT_FOUND` |
| `user`, `userByUserName` | public | `USER_NOT_FOUND` (missing/unverified/deleted, or they blocked me), `YOU_BLOCKED_USER` |
| `Profile.posts`, `userPosts` | public | `USER_NOT_FOUND`, `YOU_BLOCKED_USER`, `PRIVATE_ACCOUNT` |
| `post` | public | `POST_NOT_FOUND` (missing, only_me, block either way), `FOLLOWERS_ONLY_POST` |
| `feed` | required | `UNAUTHENTICATED` (malformed cursor = `VALIDATION_ERROR` path `cursor`) |
| `myPosts` | required | `UNAUTHENTICATED`, `USER_NOT_FOUND` |
| `createPost` | required | `UNAUTHENTICATED`, `EMPTY_POST`, `RATE_LIMITED` |
| `updatePost` | required | `UNAUTHENTICATED`, `POST_NOT_FOUND`, `NOT_POST_OWNER`, `NOTHING_TO_UPDATE`, `EMPTY_POST` |
| `deletePost` | required | `UNAUTHENTICATED`, `POST_NOT_FOUND`, `NOT_POST_OWNER` |
| `comments` | public | `POST_NOT_FOUND`, `FOLLOWERS_ONLY_POST` |
| `replies` | public | `COMMENT_NOT_FOUND` (missing, a reply id, a blocked author), `POST_NOT_FOUND`, `FOLLOWERS_ONLY_POST` |
| `comment` | public | `COMMENT_NOT_FOUND`, `POST_NOT_FOUND`, `FOLLOWERS_ONLY_POST` |
| `createComment` | required | `UNAUTHENTICATED`, `EMPTY_COMMENT`, `POST_NOT_FOUND`, `FOLLOWERS_ONLY_POST`, `COMMENTS_DISABLED`, `COMMENT_NOT_FOUND` (parent missing, blocked or on another post), `RATE_LIMITED` |
| `updateComment` | required | `UNAUTHENTICATED`, `COMMENT_NOT_FOUND`, `POST_NOT_FOUND`, `NOT_COMMENT_OWNER`, `NOTHING_TO_UPDATE`, `EMPTY_COMMENT` |
| `deleteComment` | required | `UNAUTHENTICATED`, `COMMENT_NOT_FOUND`, `CANNOT_DELETE_COMMENT` |
| `notifications`, `unseenNotificationsCount`, `markAllNotificationsSeen` | required | `UNAUTHENTICATED` |
| `markNotificationSeen`, `deleteNotification` | required | `UNAUTHENTICATED`, `NOTIFICATION_NOT_FOUND` |
| `messages`, `markConversationRead` | required | `UNAUTHENTICATED`, `CANNOT_MESSAGE_SELF`, `USER_NOT_FOUND`, `YOU_BLOCKED_USER` |
| `conversations` | required | `UNAUTHENTICATED` |

---

## 4. Socket.io

### 4.1 Gateway

- `src/modules/message/gateway/chat.gateway.ts`: `ChatGateway`, `@injectable()`, token `controllers.ChatGateway` (it is the transport layer, like a controller). It gets `AuthGuard`, `RateLimiter`, `MessageService` and `AccessService` injected. The event typings (`ClientToServerEvents`, `ServerToClientEvents`, `SocketData`) are in `gateway/chat.events.ts`.
- `attach(server: http.Server): void` builds `new Server(server, { cors: { origin: env.corsOrigins, credentials: true }, maxHttpBufferSize: 16_384, serveClient: false })` and registers `io.use(auth)` and the `connection` handler. `close(): Promise<void>` sets `closing = true`, runs `io.disconnectSockets(true)`, then `io.close()`, which also closes the HTTP server; it resolves in the close callback and ignores `ERR_SERVER_NOT_RUNNING`.
- `server.ts`: `container.resolve<ChatGateway>(TOKENS.controllers.ChatGateway).attach(server)` after `http.createServer`. Test helper: same, on port 0.
- **Single instance**: rooms and presence live in this process's memory. The Redis adapter (`@socket.io/redis-adapter`) and sticky sessions are out of scope, listed in section 10.

### 4.2 Auth middleware (`io.use`)

1. `raw = socket.handshake.auth.token` (a string, an optional `Bearer ` prefix is stripped). Missing → `connect_error` with `UNAUTHENTICATED`.
2. Connection rate limit: `consume({ name: "socket-connect", windowSeconds: 60, max: 30 }, "ip:<address>")` (`handshake.address`, the forwarded address only when `env.trustProxy`). Over → `RATE_LIMITED`.
3. `authGuard.authenticate(raw)` → the same checks as REST. `AppError` → `connect_error` with its code (`TOKEN_EXPIRED`, `INVALID_TOKEN`, `SESSION_REVOKED`, `ACCOUNT_NOT_FOUND`).
4. `socket.data = { userId, sessionId, expiresAt }`, then `socket.join("user:<userId>")`.

The error format: `const err = new Error(message) as ExtendedError; err.data = { code }; next(err)`. The client reads `err.message` and `err.data.code`.

**A live socket outlives its JWT** (15 min), so each event checks it again:
- `now >= expiresAt` → ack `TOKEN_EXPIRED`, then `socket.disconnect(true)`. The client reconnects with a fresh token.
- `send_message` also runs `authGuard.isSessionActive(user)` (one indexed `exists`). A revoked session → ack `SESSION_REVOKED` + disconnect. A logout therefore stops sending at the next message, with no coupling from `SessionService` to the gateway.

### 4.3 Events

| Event | Direction | Payload | Validation | Room / target | Ack | Errors |
| --- | --- | --- | --- | --- | --- | --- |
| `connect_error` | server → client (handshake) | `Error { message, data: { code } }` | n/a | the connecting socket | n/a | `UNAUTHENTICATED`, `TOKEN_EXPIRED`, `INVALID_TOKEN`, `SESSION_REVOKED`, `ACCOUNT_NOT_FOUND`, `RATE_LIMITED` |
| `send_message` | client → server | `{ receiverId, content, clientMessageId? }` | zod `sendMessageSchema`: `receiverId` objectId, `content` trim 1..2000, `clientMessageId` `/^[A-Za-z0-9_-]{1,64}$/` optional, `.strict()` | n/a | `(res) => void`: `{ ok: true, message: MessageView, duplicate: boolean }` or `{ ok: false, error: { code, message, details? } }` | `VALIDATION_ERROR` (`details.issues`), `CANNOT_MESSAGE_SELF`, `USER_NOT_FOUND`, `YOU_BLOCKED_USER`, `RATE_LIMITED` (`details.retryAfterSeconds`), `TOKEN_EXPIRED`, `SESSION_REVOKED`, `INTERNAL_ERROR` (masked) |
| `new_message` | server → client | `{ message: MessageView }` | n/a | `socket.to(["user:<receiverId>", "user:<senderId>"])`: the receiver's devices and the sender's **other** devices (the sending socket gets the ack instead). Never `io.emit`. Not emitted for a `duplicate`. | none | n/a |
| `typing` | client → server | `{ receiverId, isTyping }` | zod `typingSchema` (objectId, boolean, strict); not self; `AccessService.blockDirection` must be `none` | n/a | optional, same shape (`{ ok: true }`) | `VALIDATION_ERROR`, `CANNOT_MESSAGE_SELF`, `USER_NOT_FOUND`, `YOU_BLOCKED_USER`, `RATE_LIMITED`, `TOKEN_EXPIRED` |
| `user_typing` | server → client | `{ userId, isTyping }` | n/a | `socket.to("user:<receiverId>")` | none | n/a. Not persisted. In-memory throttle per socket: at most 10 `typing` events per 5s, extra ones get `RATE_LIMITED` (no Redis call per keystroke). |
| `user_online` | server → client | `{ userId }` | n/a | `io.to(friendRooms)`: the user's friends minus block relations (`MessageService.presenceAudience`). Only on the user's **first** socket. | none | n/a |
| `user_offline` | server → client | `{ userId, lastSeenAt }` | n/a | same audience, only when the **last** socket disconnects. Skipped while the gateway is closing. | none | n/a |
| `online_friends` | server → client | `{ userIds: string[] }` | n/a | the connecting socket, right after connect | none | n/a. Small addition so `user_online` is useful to a client that connects later (section 10, question 3) |

A `send_message` or `typing` without an ack callback still runs. Its errors are logged at debug level and dropped (nothing is broadcast).

**send_message flow** (gateway): check expiry and session → `parseArgs(sendMessageSchema)` → `rateLimiter.assertWithin({ name: "send-message", windowSeconds: 60, max: 60 }, "user:<id>")` (fail open) → `messageService.send(userId, dto)` → `ack({ ok: true, … })` → emit `new_message` unless `duplicate`. Errors go through `normalizeError`, unknown ones are masked as `INTERNAL_ERROR` and logged with the stack. The ack is always called once.

### 4.4 Presence

- `Map<userId, Set<socketId>>` inside the gateway. On connect: add; if the set size went 0 → 1, look up `presenceAudience(userId)` and emit `user_online`. On disconnect: remove; if it is now 0 and not `closing`, emit `user_offline`.
- `presenceAudience(userId)` = `FriendListRepository.findFriendIds` minus `AccessService.blockedIdsFor` (two reads). Emitting to rooms that have no sockets costs nothing.
- `online_friends` = the audience filtered by the map.
- The friendship or block state is read at the moment of the transition. An unfriend or block while both are online doesn't send a correction event (noted as a limitation).

---

## 5. Message model and service

### 5.1 `Message` (`src/modules/message/model/message.model.ts`)

```ts
export const MESSAGE_LIMITS = Object.freeze({ contentMaxLength: 2000, clientIdMaxLength: 64 });

export interface IMessage {
    senderId: Types.ObjectId;
    receiverId: Types.ObjectId;
    pairKey: string;              // pairKeyOf(senderId, receiverId), reused from friend-request.model.ts
    content: string;              // trim, 1..2000
    clientMessageId?: string;
    readAt?: Date | null;
    createdAt: Date;              // timestamps: { createdAt: true, updatedAt: false }
}
```

Indexes:
- `{ pairKey: 1, createdAt: -1, _id: -1 }`: history, newest first, with the cursor.
- `{ senderId: 1, clientMessageId: 1 }` unique, `partialFilterExpression: { clientMessageId: { $type: "string" } }`: idempotent retries.
- `{ receiverId: 1, readAt: 1, pairKey: 1 }`: `markRead` (`updateMany`) and the unread counts of a conversations page.

`pairKeyOf` moves to `src/lib/utils/pair-key.ts` and is re-exported from `friend-request.model.ts`, so the message module doesn't import from the friend model. No behavior change.

### 5.2 `Conversation` (`src/modules/message/model/conversation.model.ts`): a per-pair summary

```ts
export interface IConversation {
    pairKey: string;                       // unique
    participants: Types.ObjectId[];        // [a, b] sorted
    lastMessage: { _id: Types.ObjectId; senderId: Types.ObjectId; content: string; createdAt: Date };
    lastMessageAt: Date;
    createdAt: Date;
}
```

Indexes: `{ pairKey: 1 }` unique and `{ participants: 1, lastMessageAt: -1, _id: -1 }`.

Why it's needed: see section 10, disagreement 2. `lastMessage.content` is the first 200 chars.

### 5.3 Repositories

`MessageRepository extends AbstractRepository<IMessage>`:
- `create(data, session?)`
- `findByClientId(senderId, clientMessageId)`
- `listByPair(pairKey, cursor, limit)` (fetches `limit + 1`)
- `markRead(pairKey, receiverId): Promise<number>` (`updateMany { pairKey, receiverId, readAt: null } → { $set: { readAt: now } }`)
- `unreadCounts(receiverId, pairKeys): Promise<Map<string, number>>` (one aggregate)
- `deleteById(id, session?)`
- `findLatest(pairKey, session?)`

`ConversationRepository extends AbstractRepository<IConversation>`:
- `ensure(pairKey, participants)` (upsert with `$setOnInsert`, ignores E11000, runs **before** the transaction, like `FriendListRepository.ensure`)
- `touch(pairKey, lastMessage, session?)` (conditional update: only if the stored `lastMessageAt` is older, or equal with a smaller `_id`)
- `refreshLast(pairKey, last | null, session?)`
- `listForUser(userId, excludeIds, cursor, limit)`: `{ participants: { $all: [me], $nin: blocked } }` + `cursorFilter(cursor, "lastMessageAt")`, sorted `{ lastMessageAt: -1, _id: -1 }`, `limit + 1`.

### 5.4 DTO (`src/modules/message/dto/message.dto.ts`)

- `sendMessageSchema`
- `typingSchema`
- `historySchema = cursorPaginationSchema.extend({ withUserId: objectIdSchema("user id") })`
- `conversationsSchema = cursorPaginationSchema`
- `withUserSchema = z.object({ withUserId: objectIdSchema("user id") })`

### 5.5 `MessageService` (`services.Message`)

```ts
export interface MessageView {
    _id: Types.ObjectId; senderId: Types.ObjectId; receiverId: Types.ObjectId;
    content: string; clientMessageId: string | null; readAt: Date | null; createdAt: Date;
}
```

| Method | Rules |
| --- | --- |
| `send(senderId, dto): Promise<{ message: MessageView; duplicate: boolean }>` | 1. self → 400 `CANNOT_MESSAGE_SELF`. 2. receiver active and verified (`UserRepository.findActiveIds`) else 404 `USER_NOT_FOUND`. 3. `access.assertNotBlocked(sender, receiver)`. 4. `conversations.ensure`. 5. `runInTransaction`: `messages.create`, then `conversations.touch` (awaited one after the other). 6. E11000 on `clientMessageId` caught **outside** the transaction → `findByClientId` → `duplicate: true`. 7. **Write-then-verify**: after commit, check `blockDirection` again. If a block landed meanwhile: one transaction with `deleteById` + `refreshLast(findLatest)`, then throw the block error (same pattern as follow and friend request). No background work, nothing else to clean. |
| `history(viewerId, { withUserId, cursor, limit })` | self → `CANNOT_MESSAGE_SELF`; partner active and verified else `USER_NOT_FOUND`; `assertNotBlocked`; `listByPair` + `buildCursorPage`. Newest first. |
| `conversations(viewerId, { cursor, limit })` | `blockedIdsFor(viewer)` → `listForUser` → `buildCursorPage(rows, limit, (row) => row.lastMessageAt)` → `unreadCounts` for the page (one aggregate). Returns `{ partnerId, lastMessage, unreadCount, lastMessageAt }`. The partner is resolved by the `publicUser` loader (null when the account is deleted). |
| `markRead(viewerId, withUserId)` | same checks as `history`, returns the updated count. |
| `presenceAudience(userId): Promise<string[]>` | friends minus block relations. |

Not cached (no `ResponseCache` use), and no notification type (a `MESSAGE` push is out of scope, section 10). Blocking hides the conversation and its history while the block lasts. Unblocking shows them again; nothing is deleted. `BlockService` is unchanged.

---

## 6. Files

### 6.1 New

```
src/graphql/graphql.ts                         buildGraphQLSchema, buildGraphQLHandler, graphqlErrorHandler
src/graphql/context.ts                         GraphQLContextFactory (@injectable), GraphQLContext, Loaders
src/graphql/auth.ts                            requireAuth
src/graphql/errors.ts                          formatGraphQLError
src/graphql/validation.ts                      parseArgs
src/graphql/rules.ts                           depthLimitRule, listLimitRule, operationSizeRule
src/graphql/loaders.ts                         createLoaders(...)  (publicUser, replyPreview)
src/graphql/common.type.ts                     DateTime scalar, PageInfo, root Query/Mutation
src/graphql/user/user.type.ts                  + user.resolver.ts
src/graphql/post/post.type.ts                  + post.resolver.ts
src/graphql/comment/comment.type.ts            + comment.resolver.ts
src/graphql/notification/notification.type.ts  + notification.resolver.ts
src/graphql/message/message.type.ts            + message.resolver.ts            (phase 2)
src/lib/utils/pair-key.ts                      pairKeyOf (moved)

src/modules/message/model/message.model.ts
src/modules/message/model/conversation.model.ts
src/modules/message/repository/message.repository.ts
src/modules/message/repository/conversation.repository.ts
src/modules/message/service/message.service.ts
src/modules/message/dto/message.dto.ts
src/modules/message/errors.ts                  cannotMessageSelf
src/modules/message/interface/message.interface.ts   MessageView, ConversationRow
src/modules/message/gateway/chat.gateway.ts
src/modules/message/gateway/chat.events.ts

test/helpers/graphql.ts                        gql(request, query, variables, user?) → { status, body }, expectGqlError(res, code)
test/helpers/sockets.ts                        startChatServer(container), connectAs(user), waitFor(socket, event), expectNoEvent(socket, event, ms), emitAck(socket, event, payload)
test/helpers/queries.ts                        countQueries(fn) through mongoose.set("debug", …), grouped by collection
test/regression/phase-6a-graphql.test.ts
test/regression/phase-6b-chat.test.ts
```

### 6.2 Changed

| File | Change |
| --- | --- |
| `src/app.ts` | mount `/graphql` + `graphqlErrorHandler` |
| `src/server.ts` | attach `ChatGateway`; new shutdown order (6.4) |
| `src/lib/middleware/auth.guard.ts` | `extractAccessToken` exported, `authenticate`, `isSessionActive` (1.4) |
| `src/lib/middleware/rate-limit.ts` | `consume`, `assertWithin` (1.4) |
| `src/lib/errors/error.handler.ts` | export `normalizeError` |
| `src/lib/utils/cursor.ts` | optional field / date accessor (1.4) |
| `src/lib/di/tokens.ts`, `src/lib/di/container.ts` | new tokens and `registerSingleton` lines |
| `src/modules/comment/service/comment.service.ts` | `reply(..., { expectedPostId })`, `previewReplies` |
| `src/modules/comment/repository/comment.repository.ts` | `firstRepliesFor` |
| `src/modules/comment/dto/comment.dto.ts` | `createCommentInputSchema`, `replyPreviewSchema` |
| `src/modules/post/dto/post.dto.ts`, `user/dto/user.dto.ts`, `notification/dto/notification.dto.ts` | id-argument schemas where missing |
| `src/modules/friend/model/friend-request.model.ts` | re-export `pairKeyOf` from `lib/utils/pair-key.ts` |
| `test/helpers/db.ts` | add `Message`, `Conversation` to `models` |
| `test/helpers/users.ts` | `seedMessage(from, to, content, createdAt?)` |
| `README.md` | GraphQL section (endpoint, auth, error format, operations), Socket.io section (events table), notification types fix |
| `CLAUDE.md` | Architecture: `src/graphql/` layout and rules (resolver = controller, `parseArgs` first, `requireAuth`, never cached, DataLoaders), the `message` module, ChatGateway and socket rules, the validation exception for `/graphql` (validated inside resolvers), the shutdown order |
| `package.json` | dependencies (6.5) |

### 6.3 New DI tokens

| Token | Class | Phase |
| --- | --- | --- |
| `utils.GraphQLContext` | `GraphQLContextFactory` | 1 |
| `repositories.Message` | `MessageRepository` | 2 |
| `repositories.Conversation` | `ConversationRepository` | 2 |
| `services.Message` | `MessageService` | 2 |
| `controllers.ChatGateway` | `ChatGateway` | 2 |

Every one gets `@injectable()`, `@inject(TOKENS…)` on every constructor parameter, `import type` for the types, and a `registerSingleton` line. `test/di.test.ts` picks them up through the token table.

### 6.4 Shutdown order (`server.ts`)

```
shutdown(signal):
  chat.close()                     // closing=true → disconnectSockets(true) → io.close() closes the HTTP server
  server.closeIdleConnections()
  → background.drain(5000)
  → Promise.allSettled([disconnectDB(), cacheProvider.disconnect()])
  → process.exit(code)
  (10s hard exit unchanged)
```

Socket.io is closed **before** the DB, so no event handler can reach Mongo after `disconnectDB`.

### 6.5 Dependencies

| Package | Type | Reason |
| --- | --- | --- |
| `graphql` | dependency | the runtime (validation rules, `GraphQLError`, scalar) |
| `graphql-http` | dependency | the HTTP handler (decision 1) |
| `@graphql-tools/schema` | dependency | `makeExecutableSchema` for SDL + resolver maps |
| `dataloader` | dependency | per-request batching |
| `socket.io` | dependency | chat server |
| `socket.io-client` | devDependency | tests |

No others. The depth and size rules are written in place (about 60 lines) rather than adding `graphql-depth-limit`, which is unmaintained and has no ESM types.

---

## 7. Build phases

### Phase 1: GraphQL (one session)

1. Install `graphql graphql-http @graphql-tools/schema dataloader`. Check that graphql-http has `formatError` and the `Response` return from `context`, and see how it answers validation errors under `application/json`. Write the result in the plan's checklist.
2. Refactors from 1.4 (auth guard, rate limiter, `normalizeError`, cursor). Run `npm test`: everything still green before anything new is added.
3. `src/graphql/` core: errors, validation, auth, rules, context, loaders, `common.type.ts`, `graphql.ts`. Mount in `app.ts`.
4. Comment additions: `expectedPostId`, `previewReplies`, `firstRepliesFor`, dto schemas.
5. Features: user, post, comment, notification (type + resolver each).
6. `test/helpers/graphql.ts`, `test/helpers/queries.ts`, `test/regression/phase-6a-graphql.test.ts` (scenarios 8.1).
7. README (GraphQL + notification types), CLAUDE.md, `npm run build`, `npm test`, `npm run typecheck:test`.

#### Phase 1 checklist: step 1 findings (graphql-http 1.23.1, graphql 17.1.0, @graphql-tools/schema 11.0.10, dataloader 2.2.3)

- [x] **`formatError` exists**, but its signature is `(err) => GraphQLError | Error`: it gets no request, so it can't add the `correlationId`. **Chosen**: build the server-agnostic `createHandler` (from `graphql-http`, not `graphql-http/lib/use/express`) per request, with `formatError` closing over `req.correlationId`. `createHandler` only destructures its options and returns a closure, so this costs nothing. Our own small Express adapter replaces `use/express`, which also logs with `console.error` and answers an empty 500 when the handler throws; ours calls `next(err)` instead.
- [x] **`context` may return a `Response` tuple** (`[body, { status, statusText, headers }]`), which is sent as is. Used for the 401 on a present but invalid token. The context runs **after parse and before validation**: a syntax error with a bad token is a 400 parse error, a validation error with a bad token is the 401. A context that throws is not caught by graphql-http (the adapter would answer an empty 500), so ours never throws: it maps every error to a tuple.
- [x] **Request errors and the HTTP status**: parse errors, validation errors (incl. our depth, list and size rules) and an unknown `operationName` are `GraphQLError`s without `data`. With `Accept: application/graphql-response+json` they are **400**; with `Accept: application/json`, `*/*` or no `Accept` they are **200** with `{ errors }` and no `data` (GraphQL-over-HTTP "legacy watershed" rule). The plan's "syntax error → 400" therefore holds for `application/graphql-response+json` only; the tests pin both.
- [x] **Bad request parameters** (missing `query`, non-string `query`, `variables` not an object, unparsable body) are thrown by graphql-http as a plain `Error` and always answered with **400**, through `formatError`. So `formatError` treats a non-`GraphQLError` as `BAD_REQUEST` (400) with graphql-http's message, never as `INTERNAL_ERROR`. Resolver errors always arrive wrapped in a `GraphQLError` with `originalError`.
- [x] A content type other than `application/json` → **415** with an empty body (a plain HTML form can't post to `/graphql`: CSRF-safe). Malformed JSON never reaches graphql-http: `express.json` fails first and `graphqlErrorHandler` answers 400 `INVALID_JSON`.
- [x] graphql 17 scalars use `coerceOutputValue` / `coerceInputValue` / `coerceInputLiteral` (`serialize`/`parseValue`/`parseLiteral` are deprecated). `NoSchemaIntrospectionCustomRule` is exported from `graphql`.

### Phase 2: Socket.io + message history (one session)

1. Install `socket.io`, `socket.io-client -D`.
2. `pair-key.ts` move. Message module: models, repositories, dto, errors, service. Tokens + container.
3. `ChatGateway` (auth, events, presence), `server.ts` attach + shutdown order.
4. GraphQL `message.type.ts` / `message.resolver.ts` + the `publicUser` loader uses.
5. `test/helpers/sockets.ts`, `test/regression/phase-6b-chat.test.ts` (scenarios 8.2).
6. README (Socket.io), CLAUDE.md, build, all test commands.

Tests in both phases make real HTTP requests to `/graphql` with supertest, and phase 2 uses real `socket.io-client` connections (`transports: ["websocket"]`, `forceNew: true`) to `http.createServer(createApp(container))` with the gateway attached and listening on port **0**. Every test asserts the DB state, fake push/cache state, or the received events, not only the status. Background work is awaited with `vi.waitFor`, negatives with `settle()` / `expectNoEvent(…, 300)`. The servers and sockets are closed in `afterEach`/`afterAll`.

---

## 8. Test scenarios

### 8.1 GraphQL (`phase-6a-graphql.test.ts`)

**Transport and errors**
- A POST with no `query` → 400. Bad JSON → 400 `INVALID_JSON` in the `errors[]` shape with `correlationId`. GET `/graphql` → 404 `ROUTE_NOT_FOUND`.
- Syntax error → 400 `GRAPHQL_PARSE_FAILED`. Unknown field → 400 `GRAPHQL_VALIDATION_FAILED`.
- Depth 7 → rejected. Depth 5 (`comments → items → replies → replyTo → userName`) → accepted.
- Literal `limit: 51` → validation error. `limit` 51 through variables → `VALIDATION_ERROR` path `limit`. `replies(limit: 11)` rejected. 11 root aliases → rejected.
- A resolver that throws a plain `Error` (mini schema in a unit test, or a forced repository failure through `vi.spyOn`) → `INTERNAL_ERROR`, message "Something went wrong", no `details`, no stack.
- Two root fields, one failing (`post(id: hidden)`, `me`) → `me` data present, `post: null`, one error with path `["post"]`.
- Introspection off when `env.isProduction` (unit-level on `buildGraphQLSchema` rules).

**Auth on every protected operation** (table-driven over all 15 protected operations): no token → `UNAUTHENTICATED`, `extensions.status` 401, HTTP 200, and **no DB write** (e.g. `createPost` → `Post` count unchanged). Expired token → HTTP 401 `TOKEN_EXPIRED`. Revoked session (session deleted) → 401 `SESSION_REVOKED`. Deleted account → 401 `ACCOUNT_NOT_FOUND`. The access cookie works like the Bearer header. A public query with no token works, and with a bad token → 401.

**ID validation**: for every operation with an ID argument, `"abc"` → `VALIDATION_ERROR` with `details.issues[0].path` = the argument, plus a query-count check showing **0** DB queries ran. `createComment` with a bad `parentId` → path `parentId`. A malformed cursor → path `cursor`.

**Posts / feed / profiles**
- `createPost` stores the post (DB), bumps `ver:posts:<me>` (fake cache), and is limited: the 31st call → `RATE_LIMITED`, shared with REST (29 REST + 2 GraphQL).
- `updatePost` by a non-owner → `NOT_POST_OWNER`, DB unchanged. `deletePost` soft-deletes the post and its comments and removes their notifications.
- `post` (only_me of someone else) → `POST_NOT_FOUND`. Followers-only for a stranger → `FOLLOWERS_ONLY_POST`. For a friend → visible.
- Block: B blocked A → A's `post(id of B's post)` → `POST_NOT_FOUND`, `user(B)` → `USER_NOT_FOUND`. A blocked B → `user(B)` → `YOU_BLOCKED_USER`, `userPosts(B)` → `YOU_BLOCKED_USER`.
- Private account: anonymous `userPosts` → `PRIVATE_ACCOUNT`. `Profile.posts` gives the same result as `userPosts`.
- `feed` cursor pagination: 25 posts, `limit: 10` → 10/10/5, no duplicates, `hasNextPage` false at the end, the same order as REST `/api/feed`. A post created between pages doesn't shift page 2.
- `feed` doesn't show a blocked user's posts or others' `only_me` posts.

**Comments and replies (requirement 4)**
- `createComment` top-level → DB comment, `commentsCount` +1, COMMENT notification for the post owner (`vi.waitFor`), none when commenting on your own post.
- With `parentId` → reply; `repliesCount` +1, `commentsCount` +1, REPLY to the parent author. A reply to a reply attaches to the top level with `replyTo` set. A `parentId` from another post → `COMMENT_NOT_FOUND`, **no** writes. Self-reply → no notification.
- `comments` returns top-level only. `replies` pages oldest first, and a reply id → `COMMENT_NOT_FOUND`.
- `updateComment` by a non-owner → `NOT_COMMENT_OWNER`. By the owner → `isEdited`.
- `deleteComment` by the post owner (not the author) → OK. By a third user → `CANNOT_DELETE_COMMENT`. A top-level delete soft-deletes its replies, `commentsCount -(1+n)`, and removes the COMMENT and REPLY notifications from the DB.
- A blocked author's comments are not in `comments`, and `replyTo` is null for a blocked user.

**Notifications (requirement 5)**
- `notifications` returns `isSeen: false`. `unseenNotificationsCount` counts them. `markNotificationSeen` → DB `isRead: true`, count -1. Someone else's id → `NOTIFICATION_NOT_FOUND`, DB unchanged. `markAllNotificationsSeen` returns the count and the DB shows all read. `deleteNotification` removes it. Cursor paging over 25.
- A blocked sender's notifications are hidden from the list and the count.

**No N+1** (`countQueries`):
- `feed(limit: 20)` with 20 posts by 5 authors, selecting `author { userName }`: the same number of `users` queries as with 2 posts (constant, ≤ 1 `users` find).
- `comments(limit: 20) { items { author replyTo replies(limit: 3) { author replyTo } } }` with 20 comments × 3 replies: exactly **1** `comments` aggregate for the replies, and the user lookups are constant as the comment count grows (20 vs 5 → same count).
- `notifications(limit: 20) { items { sender { userName } } }` with 20 senders: 1 `users` find.
- `conversations { items { partner lastMessage } }` and `messages { items { sender receiver } }` (phase 2): 1 `users` find each.

### 8.2 Chat (`phase-6b-chat.test.ts`)

**Handshake**: no token → `connect_error` `UNAUTHENTICATED`. Expired → `TOKEN_EXPIRED`. Garbage → `INVALID_TOKEN`. Revoked session → `SESSION_REVOKED`. Deleted user → `ACCOUNT_NOT_FOUND`. Valid → connected, in room `user:<id>` (checked server side with `io.in("user:<id>").fetchSockets()`). The 31st connection in a minute from one IP → `RATE_LIMITED`.

**Delivery**
- A, B, C connected; A → B: the ack has the saved message (DB row with the right `pairKey`, `content`, `senderId`/`receiverId`; the conversation updated). B gets `new_message` once. A's second tab gets it. A's sending socket gets **no** `new_message`. **C gets nothing** (`expectNoEvent`).
- After the send, GraphQL `messages(withUserId: B)` as A returns it, and `conversations` as B shows A with `unreadCount: 1`. After `markConversationRead` → `readAt` set in DB, `unreadCount: 0`.
- `clientMessageId` sent twice → one DB row, the second ack has `duplicate: true`, and B gets **one** `new_message`.

**Ack errors**: bad `receiverId` → `VALIDATION_ERROR` path `receiverId`. Empty and 2001-char content → `VALIDATION_ERROR`. Extra field → `VALIDATION_ERROR`. Self → `CANNOT_MESSAGE_SELF`. Unknown/deleted/unverified receiver → `USER_NOT_FOUND`. B blocked A → `USER_NOT_FOUND`. A blocked B → `YOU_BLOCKED_USER`. No DB row in any of these cases. Token expiry mid-connection (`advanceTime` past `exp`) → `TOKEN_EXPIRED` and the socket is disconnected. Session deleted while connected → `SESSION_REVOKED`. A repository failure (`vi.spyOn`) → `INTERNAL_ERROR`, masked.

**Rate limit**: 60 messages OK, the 61st → `RATE_LIMITED` with `retryAfterSeconds`, and 60 rows in DB. With the fake cache "not ready" → no limit (fail open).

**Block race**: a block inserted while `send` runs (`vi.spyOn` on `conversations.touch` to insert the Block first) → the message is deleted after commit, the conversation's `lastMessage` goes back to the previous one, the ack is the block error, and no `new_message` is emitted.

**Typing**: A `typing { receiverId: B, isTyping: true }` → B gets `user_typing { userId: A, isTyping: true }`, C gets nothing, and the DB has no new documents. Blocked either way → ack error and B gets nothing. 11 events in 5s → the 11th gets `RATE_LIMITED`.

**Presence (multi-tab)**: A and B are friends, C is not a friend, D is a friend who blocked A. B, C and D are connected. A tab 1 connects → B gets `user_online { userId: A }` once; C and D get nothing. A tab 2 → B gets nothing more. Tab 1 disconnects → nothing. Tab 2 disconnects → B gets `user_offline` with `lastSeenAt`. On connect, A gets `online_friends` containing B and not D.

**History via GraphQL**: 35 seeded messages → `messages(limit: 10)` pages newest first, 10/10/10/5, no overlap. A blocked pair → `messages` gives `USER_NOT_FOUND` / `YOU_BLOCKED_USER`, and the conversation is gone from `conversations`. After unblock, both are back. `conversations` with 25 partners pages by last activity, and a new message moves its conversation to the top.

**Shutdown**: `chat.close()` disconnects the clients (the client sees `disconnect` with reason `io server disconnect`), the HTTP server stops listening, and no `user_offline` is emitted during close.

---

## 9. CLAUDE.md conventions to add (in the phase that builds them)

- `src/graphql/` is an entry layer like `route.ts`: it may import from modules. Resolvers are factories `build<X>Resolvers(container)`, act as controllers, start with `parseArgs`, and call one service. No Mongoose and no business rules in resolvers.
- `/graphql` is validated inside the resolvers, not with `validate()`, and it's never cached.
- Socket events validate with zod, ack `{ ok, … }`, never `io.emit` private data, and target only `user:<id>` rooms.
- The shutdown order.

---

## 10. Disagreements and open questions

### Disagreements

1. **Decision 5 (DataLoaders for Post.author, Comment.author, Comment.replyTo, Notification.sender).** In this codebase the services already return these fields embedded, each list built with one `$in` (`FeedService.list`, `CommentService.toViews`, `NotificationService.list`), and `toViews` applies the rule that hides `replyTo` for blocked users. A DataLoader on top would add a second identical `users` query per request, and for `replyTo` it would have to repeat the block-hiding rule in `src/graphql/`, which breaks decision 2. **Proposal**: these fields use the service values. DataLoaders are used where the service returns ids or where a nested field would otherwise run per parent: `Message.sender/receiver`, `Conversation.partner` (`publicUser`) and `Comment.replies` (`replyPreview`). The N+1 tests (8.1) cover every nested field either way. If you still want loaders for the embedded fields, the cheap form is to `prime()` the `publicUser` loader with the embedded users.
2. **Decision 11, how to build `conversations`.** An aggregate over `messages` (`$match` my messages → `$sort` → `$group` by `pairKey`) reads every message the user ever sent or received on each call, and a cursor over a `$group` result can't use an index. **Proposal**: a small `Conversation` summary per pair (5.2), written in the same transaction as the message, so `conversations` is an indexed, cursor-paged read. It adds one collection and one conditional write per message. The decision's message model is unchanged.
3. **Decision 3, "no user → UNAUTHENTICATED"** is kept for a **missing** token. A **present but invalid** token is a 401 at the HTTP level with the REST codes (`TOKEN_EXPIRED`, …), so clients use the same refresh logic for REST and GraphQL, and a public query with a stale token doesn't silently come back as anonymous data.

### Open questions (defaults used in the plan, change before phase 2 if needed)

1. **Who can message whom?** Default: any active, verified user who isn't in a block relation, private accounts included. Alternative: only friends or accepted followers (through `canSeeAudienceContent`).
2. **`readAt`.** The decision includes it but no requirement sets it. The plan adds `markConversationRead` and `Conversation.unreadCount` (small). A socket read-receipt event is out of scope.
3. **`online_friends` on connect.** An addition beyond the decision, a few lines, and it makes `user_online` usable for a client that connects later. Drop it if unwanted.
4. **Push for offline receivers** (a `MESSAGE` notification type): out of scope. It would need a new `NotificationType` and a `buildMessage` case.
5. **GraphQL `sendMessage` mutation**: not planned. Sending is socket-only per the assignment.
6. **Rate-limit numbers**: `send-message` 60/min, `socket-connect` 30/min per IP, `graphql` 300/min per IP, typing 10 per 5s per socket (in-memory). Confirm.

### Known limits

- Single instance: rooms and presence are in-process. Multiple instances need `@socket.io/redis-adapter`, sticky sessions, and presence counts in Redis. Out of scope.
- Presence doesn't send a correction when a friendship or block changes while both users are online. The next connect/disconnect is correct.
- Revoking a session stops the socket at its next `send_message` or at token expiry, not instantly.
- No GraphQL subscriptions: real-time is Socket.io only (the course's polling vs websockets topic: GraphQL is used for request/response and history, websockets for push).
- No file uploads over GraphQL: attachments stay on REST (multer + S3).
