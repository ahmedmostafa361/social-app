# Social App API

Express 5 + TypeScript + MongoDB (Mongoose) + Redis.

## Run

```bash
npm install
cp .env.example .env
npm run dev
```

Production: `npm run build && npm start`.

MongoDB must be running. Uploads go to S3 (`S3_*` variables). Push notifications use Firebase and are optional: leave the `FIREBASE_*` variables empty to turn them off. For Redis, set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` to use Upstash, or leave them empty to use a local Redis. If Redis is unavailable, the app keeps working (rate limiting, login lockout and the response cache are skipped with a warning).

## Auth — `/api/auth`

| Method | Path | Description |
| --- | --- | --- |
| POST | `/register` | Create account and email a 6-digit verification code |
| POST | `/verify-account` | Verify email with `{ email, code }` |
| POST | `/resend-verification` | Send a new verification code |
| POST | `/login` | `{ email, password, fcmToken? }`. Returns access + refresh token (also set as httpOnly cookies). `fcmToken` links this device to the new session for push notifications |
| POST | `/google` | Google sign-in with `{ idToken, fcmToken? }` |
| POST | `/refresh-token` | Rotate tokens (body `refreshToken` or cookie). Reusing an old refresh token revokes the session |
| POST | `/logout` | Revoke current session. Its device token stops receiving pushes |
| POST | `/logout-all` | Revoke every session |
| GET | `/sessions` | List active sessions |
| DELETE | `/sessions/:sessionId` | Revoke one session |
| POST | `/forgot-password` | Email a password reset code |
| POST | `/reset-password` | `{ email, code, newPassword, confirmPassword }`, revokes all sessions |

## Users — `/api/users`

| Method | Path | Description |
| --- | --- | --- |
| GET / PATCH | `/me` | Get / update own profile |
| GET / PATCH | `/me/settings` | `isPrivate`, `emailNotifications` and `pushNotifications` (turns push off, notifications are still stored). Switching to public auto-accepts pending requests |
| PATCH | `/me/password` | Change password, revokes other sessions |
| GET | `/me/followers`, `/me/following` | Own lists |
| DELETE | `/me/followers/:userId` | Remove a follower |
| GET | `/me/follow-requests` | Incoming requests |
| GET | `/me/follow-requests/sent` | Outgoing requests |
| POST | `/me/follow-requests/:userId/accept` | Accept request |
| DELETE | `/me/follow-requests/:userId` | Decline request |
| GET | `/search?q=&page=&limit=` | Search by username |
| GET | `/suggestions?limit=` | People followed by people you follow, then popular users |
| GET | `/username/:userName` | Profile by username |
| GET | `/:userId` | Profile by id |
| GET | `/:userId/posts?page=&limit=` | Posts of one user, newest first, page-based, not cached. Optional auth. The owner sees everything, including `only_me`. An accepted follower or a friend sees `public` and `followers` posts. Anyone else (and anonymous) sees `public` posts of a public account; a private account gives 403 `PRIVATE_ACCOUNT`. Unknown, deleted or unverified user: 404 `USER_NOT_FOUND`. They blocked you: 404 `USER_NOT_FOUND`. You blocked them: 403 `YOU_BLOCKED_USER` |
| GET | `/:userId/followers`, `/:userId/following` | Hidden for private accounts unless you follow them |
| POST / DELETE | `/:userId/follow` | Follow (or request if private) / unfollow (or cancel request) |
| PATCH / DELETE | `/me/profile-picture` | PATCH: upload with multipart field `image` (jpg, png, webp, gif, max 5MB). DELETE: remove |
| POST | `/me/profile-picture/upload-url` | `{ contentType, size }` returns a presigned S3 `uploadUrl`. PUT the file there with the same `Content-Type` |
| POST | `/me/profile-picture/confirm` | `{ key }` after the PUT. The file is checked (exists, real image, size) and set as the picture |
| POST | `/profile-picture/webhook` | Called by the S3 Lambda trigger with header `x-webhook-secret`. Enabled only when `UPLOAD_WEBHOOK_SECRET` is set |
| POST / DELETE | `/me/devices` | `{ token }` register / remove a Firebase (FCM) device token for push notifications. A token belongs to one account and session: registering it again elsewhere takes it from the old one. Max 10 per user |

Image and video URLs in responses are signed S3 links that stay valid for at least one hour.

## Posts — `/api/posts`

Create and update accept JSON, or `multipart/form-data` with up to 4 files in the `attachments` field (images up to 5MB, videos mp4/mov/webm up to 50MB). File types are checked from the file content, not the name.

| Method | Path | Description |
| --- | --- | --- |
| POST | `/` | `content`, `visibility` (`public`, `followers`, `only_me`), `allowsComments`. Needs text or at least one file |
| GET | `/?page=&limit=` | Your posts, newest first |
| GET | `/:postId` | One post. Followers-only posts and posts by private accounts need an accepted follow |
| PATCH | `/:postId` | Owner only. Same fields, plus new `attachments` and `removeAttachments` (attachment ids) |
| DELETE | `/:postId` | Owner only. Also deletes its comments and files |

## Feed — `/api/feed`

| Method | Path | Description |
| --- | --- | --- |
| GET | `/?cursor=&limit=` | Auth required. Home feed, newest first, limit 1..50 (default 20), never cached. Shows your own posts (any visibility) and the `public` and `followers` posts of users you follow (accepted only) and of your friends, private accounts included. Blocked users (either direction) and inactive users are left out. `data`: `PostView[]`, `pagination`: `{ nextCursor, hasNextPage }`. Send `nextCursor` back as `cursor`. A malformed cursor is a 400 `VALIDATION_ERROR` with `details.issues[0].path = "cursor"` |

## Notifications — `/api/notifications`

Stored in-app for 90 days. Types produced today: `FOLLOW`, `FOLLOW_REQUEST`, `FOLLOW_ACCEPTED`, `FRIEND_REQUEST`, `FRIEND_ACCEPTED`, `COMMENT` (top-level comments, to the post owner), `REPLY` (replies, to the replied-to author only) and `NEW_LOGIN`. Nobody is notified about their own action. Senders in a block relation are hidden. Never cached.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/?cursor=&limit=` | Newest first, limit 1..50 (default 20). `data`: `[{ _id, type, isRead, createdAt, sender: PublicUser \| null, target: { type, id, postId? } }]`, `pagination`: `{ nextCursor, hasNextPage }`. A malformed cursor is a 400 |
| GET | `/unread-count` | `{ count }` |
| PATCH | `/read-all` | `{ updated }` |
| PATCH | `/:notificationId/read` | `{ _id, isRead: true }`. 404 `NOTIFICATION_NOT_FOUND` if missing or not yours |
| DELETE | `/:notificationId` | 404 `NOTIFICATION_NOT_FOUND` if missing or not yours |

### Notification collection

| Required field | Stored field | Notes |
| --- | --- | --- |
| `notification_id` | `_id` | ObjectId |
| `recipient_id` | `recipientId` | ObjectId, ref `User` |
| `sender_id` | `senderId` | ObjectId, ref `User`. `null` for system notifications (`NEW_LOGIN`) |
| `type` | `type` | `FOLLOW`, `FOLLOW_REQUEST`, `FOLLOW_ACCEPTED`, `FRIEND_REQUEST`, `FRIEND_ACCEPTED`, `COMMENT`, `REPLY`, `NEW_LOGIN` |
| `target_id` | `targetId` | ObjectId of the target. `targetType` says what it is: `USER`, `POST`, `COMMENT` or `SESSION`. `postId` (ObjectId, ref `Post`) is also stored for `COMMENT` and `REPLY` |
| `is_read` | `isRead` | Boolean, default `false` |
| `created_at` | `createdAt` | Date. There is no `updatedAt` |

The API uses `_id` and camelCase everywhere for consistency, so the stored names are returned as they are and the snake_case names above are not used. Indexes: `{ recipientId, createdAt: -1, _id: -1 }` (the list), `{ recipientId, isRead }`, `{ postId, type }` (sparse), `{ targetId, type }`, a unique partial `upsert_types_unique` on `{ recipientId, senderId, type, targetId }` for `FOLLOW`, `FOLLOW_REQUEST` and `FRIEND_REQUEST`, and the TTL index `createdAt_ttl_90d` that deletes notifications 90 days after `createdAt`.

## Comments

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/posts/:postId/comments` | `content`, optional image in multipart field `attachment`. The post owner gets a notification (stored, and pushed) |
| GET | `/api/posts/:postId/comments?page=&limit=&sort=newest\|oldest` | Comments of a post |
| GET | `/api/comments/:commentId` | One comment |
| PATCH | `/api/comments/:commentId` | Comment owner only. `content`, new `attachment`, or `removeAttachment=true` |
| DELETE | `/api/comments/:commentId` | Comment owner or post owner |

## GraphQL — `POST /graphql`

A second entry point over the same services as REST: the same privacy, visibility and block rules, the same errors, transactions, counters, notifications and cache invalidation. Text only: attachments stay on REST.

- **Transport**: `POST /graphql` with `Content-Type: application/json` and a body `{ "query", "variables"?, "operationName"? }`. Any other content type is a 415 (so a plain HTML form can't post to it), and `GET /graphql` is not mounted (404). Never cached. Introspection is off in production.
- **Auth**: the same access token as REST, `Authorization: Bearer <token>` or the `access_token` cookie. Without a token, public queries run anonymously and protected fields fail with `UNAUTHENTICATED`. A token that is present but invalid fails the whole request with **HTTP 401** and the REST codes (`TOKEN_EXPIRED`, `INVALID_TOKEN`, `SESSION_REVOKED`, `ACCOUNT_NOT_FOUND`), so a client refreshes exactly as it does for REST.
- **Limits**: 300 requests per minute per IP on the endpoint (429 + `Retry-After`). `createPost` and `createComment` share their REST buckets (`create-post` 30/hour, `create-comment` 120/hour per user). A query can be at most 6 levels deep, have at most 10 root fields and 200 fields in total; `limit` is at most 50 (10 on `Comment.replies`).

### Errors

Every error is `{ message, path?, locations?, extensions: { code, status, details?, correlationId } }`, where `status` is the status REST would answer and `code` is the REST code (`POST_NOT_FOUND`, `VALIDATION_ERROR` with `details.issues = [{ path, message }]`, `RATE_LIMITED` with `details.retryAfterSeconds`, …). Unexpected errors are `INTERNAL_ERROR` with the message `"Something went wrong"` and no details.

| Case | HTTP | Body |
| --- | --- | --- |
| Resolver error (`UNAUTHENTICATED`, `POST_NOT_FOUND`, `RATE_LIMITED`, …) | 200 | `data` with `null` for the failed field + `errors[]`. One failing root field doesn't remove the others |
| Syntax error / invalid query (unknown field, depth, size, literal `limit`) | 400 with `Accept: application/graphql-response+json`, 200 with `Accept: application/json` | `errors[]` with `GRAPHQL_PARSE_FAILED` / `GRAPHQL_VALIDATION_FAILED`, no `data` |
| Missing `query`, bad `variables` | 400 | `BAD_REQUEST` |
| Malformed JSON / body over 100 KB | 400 / 413 | `INVALID_JSON` / `PAYLOAD_TOO_LARGE` |
| Present but invalid token | 401 | the token code |
| Endpoint rate limit | 429 | `RATE_LIMITED` + `Retry-After` |

### Operations

| Operation | Auth | Error codes (besides `VALIDATION_ERROR` and `INTERNAL_ERROR`) |
| --- | --- | --- |
| `me: Me` | required | `UNAUTHENTICATED`, `USER_NOT_FOUND` |
| `user(id)`, `userByUserName(userName): Profile` | public | `USER_NOT_FOUND`, `YOU_BLOCKED_USER` |
| `Profile.posts(page, limit)`, `userPosts(userId, page, limit): PostPage` | public | `USER_NOT_FOUND`, `YOU_BLOCKED_USER`, `PRIVATE_ACCOUNT` |
| `post(id): Post` | public | `POST_NOT_FOUND`, `FOLLOWERS_ONLY_POST` |
| `feed(cursor, limit): PostCursorPage` | required | `UNAUTHENTICATED` |
| `myPosts(page, limit): PostPage` | required | `UNAUTHENTICATED`, `USER_NOT_FOUND` |
| `createPost(input: { content, visibility, allowsComments }): Post!` | required | `UNAUTHENTICATED`, `EMPTY_POST`, `RATE_LIMITED` |
| `updatePost(id, input): Post!` | required | `UNAUTHENTICATED`, `POST_NOT_FOUND`, `NOT_POST_OWNER`, `NOTHING_TO_UPDATE`, `EMPTY_POST` |
| `deletePost(id): Boolean!` | required | `UNAUTHENTICATED`, `POST_NOT_FOUND`, `NOT_POST_OWNER` |
| `comments(postId, page, limit, sort): CommentPage` | public | `POST_NOT_FOUND`, `FOLLOWERS_ONLY_POST` |
| `replies(commentId, page, limit): CommentPage` | public | `COMMENT_NOT_FOUND`, `POST_NOT_FOUND`, `FOLLOWERS_ONLY_POST` |
| `comment(id): Comment` | public | `COMMENT_NOT_FOUND`, `POST_NOT_FOUND`, `FOLLOWERS_ONLY_POST` |
| `createComment(input: { postId, content, parentId? }): Comment!` | required | `UNAUTHENTICATED`, `EMPTY_COMMENT`, `POST_NOT_FOUND`, `FOLLOWERS_ONLY_POST`, `COMMENTS_DISABLED`, `COMMENT_NOT_FOUND` (parent missing, hidden by a block, or on another post), `RATE_LIMITED` |
| `updateComment(id, input: { content, removeAttachment }): Comment!` | required | `UNAUTHENTICATED`, `COMMENT_NOT_FOUND`, `POST_NOT_FOUND`, `NOT_COMMENT_OWNER`, `NOTHING_TO_UPDATE`, `EMPTY_COMMENT` |
| `deleteComment(id): Boolean!` | required | `UNAUTHENTICATED`, `COMMENT_NOT_FOUND`, `CANNOT_DELETE_COMMENT` |
| `notifications(cursor, limit): NotificationCursorPage` | required | `UNAUTHENTICATED` |
| `unseenNotificationsCount: Int` | required | `UNAUTHENTICATED` |
| `markNotificationSeen(id): MarkSeenResult!` | required | `UNAUTHENTICATED`, `NOTIFICATION_NOT_FOUND` |
| `markAllNotificationsSeen: Int!` (how many were marked) | required | `UNAUTHENTICATED` |
| `deleteNotification(id): Boolean!` | required | `UNAUTHENTICATED`, `NOTIFICATION_NOT_FOUND` |
| `messages(withUserId, cursor, limit = 30): MessageCursorPage` | required | `UNAUTHENTICATED`, `CANNOT_MESSAGE_SELF`, `USER_NOT_FOUND` (missing, unverified, deleted, or they blocked me), `YOU_BLOCKED_USER` |
| `conversations(cursor, limit = 20): ConversationCursorPage` | required | `UNAUTHENTICATED` |
| `markConversationRead(withUserId): Int!` (how many were marked read) | required | `UNAUTHENTICATED`, `CANNOT_MESSAGE_SELF`, `USER_NOT_FOUND`, `YOU_BLOCKED_USER` |

`messages` pages one conversation newest first (`Message { id content createdAt readAt clientMessageId isMine sender receiver }`). `conversations` lists your conversations by last activity (`Conversation { id partner lastMessage { id content createdAt isMine } unreadCount updatedAt }`, where `id` is the partner's user id and `lastMessage.content` is the first 200 characters). A conversation with someone in a block relation (either way) is hidden from both lists while the block lasts; unblocking shows it again, nothing is deleted. `partner`, `sender` and `receiver` are `null` when the account is no longer active. Sending is Socket.io only (below).

`Comment.replies(limit: Int = 3)` returns the first replies of a top-level comment, oldest first, loaded for the whole page in one query; it is always empty on a reply. `Notification.isSeen` is the stored `isRead`. Enums are UPPER_CASE (`PUBLIC`, `FOLLOWERS`, `ONLY_ME`, `NEWEST`, `OLDEST`, …). Paged lists return `pageInfo { page limit total totalPages hasNextPage }`; the feed and notifications return `nextCursor` and `hasNextPage`.

### Examples

Reply to a comment (a reply to a reply attaches to the top-level comment and sets `replyTo`):

```graphql
mutation Reply($input: CreateCommentInput!) {
  createComment(input: $input) { id parentId content replyTo { userName } author { userName } createdAt }
}
# variables: { "input": { "postId": "665f…", "parentId": "6660…", "content": "Agreed!" } }
```

Comments with their first replies:

```graphql
query Comments($postId: ID!) {
  comments(postId: $postId, page: 1, limit: 20, sort: NEWEST) {
    items {
      id content repliesCount canDelete author { userName profilePicture }
      replies(limit: 3) { id content replyTo { userName } author { userName } }
    }
    pageInfo { page total hasNextPage }
  }
}
```

Notifications with `isSeen`, then mark them all seen:

```graphql
query Notifications($cursor: String) {
  unseenNotificationsCount
  notifications(cursor: $cursor, limit: 20) {
    items { id type isSeen createdAt targetType targetId postId sender { userName } }
    nextCursor
    hasNextPage
  }
}

mutation { markAllNotificationsSeen }
```

From PowerShell:

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:3000/graphql -ContentType "application/json" -Headers @{ Authorization = "Bearer $env:TOKEN" } -Body '{"query":"{ unseenNotificationsCount }"}'
```

## Chat — Socket.io

Real-time messages, typing and presence over Socket.io (v4) on the same port as the API. History, conversations and read state are on GraphQL (`messages`, `conversations`, `markConversationRead`). Messages are never cached and send no push notification.

### Connect

Pass the same access token as REST in `auth.token` (an optional `Bearer ` prefix is accepted). Cookies and query strings are not read.

```js
import { io } from "socket.io-client";

const socket = io("http://localhost:3000", { auth: { token: accessToken }, transports: ["websocket"] });

socket.on("connect_error", (err) => {
  // err.message, err.data.code: UNAUTHENTICATED | TOKEN_EXPIRED | INVALID_TOKEN | SESSION_REVOKED | ACCOUNT_NOT_FOUND | RATE_LIMITED
  if (err.data?.code === "TOKEN_EXPIRED") refreshThenReconnect();
});

socket.on("new_message", ({ message }) => render(message));
socket.on("online_friends", ({ userIds }) => markOnline(userIds));
socket.on("user_online", ({ userId }) => markOnline([userId]));
socket.on("user_offline", ({ userId, lastSeenAt }) => markOffline(userId, lastSeenAt));
socket.on("user_typing", ({ userId, isTyping }) => showTyping(userId, isTyping));

const res = await socket.timeout(5000).emitWithAck("send_message", {
  receiverId: "665f…",
  content: "Hi!",
  clientMessageId: crypto.randomUUID(), // optional: a retry with the same id is not stored twice
});
if (res.ok) render(res.message); else showError(res.error.code);

socket.emit("typing", { receiverId: "665f…", isTyping: true });
```

Every socket joins only its own room `user:<id>`. Private events are sent to `user:<id>` rooms only, never to everyone.

A connected socket outlives its 15-minute access token, so every event checks it again: after expiry the ack is `TOKEN_EXPIRED` and the server disconnects the socket (reason `io server disconnect`). `send_message` also checks the session: after a logout or a revoked session the ack is `SESSION_REVOKED` and the socket is disconnected. Reconnect with a fresh token.

### Events

| Event | Direction | Payload | Target | Ack / errors |
| --- | --- | --- | --- | --- |
| `connect_error` | server → client | `Error { message, data: { code, details? } }` | the connecting socket | `UNAUTHENTICATED`, `TOKEN_EXPIRED`, `INVALID_TOKEN`, `SESSION_REVOKED`, `ACCOUNT_NOT_FOUND`, `RATE_LIMITED` (30 connections per minute per IP, `details.retryAfterSeconds`) |
| `send_message` | client → server | `{ receiverId, content, clientMessageId? }`: `receiverId` an ObjectId, `content` 1..2000 characters after trim, `clientMessageId` `[A-Za-z0-9_-]{1,64}`, no other fields | — | `{ ok: true, message, duplicate }` or `{ ok: false, error: { code, message, details? } }`. Codes: `VALIDATION_ERROR` (`details.issues = [{ path, message }]`), `CANNOT_MESSAGE_SELF`, `USER_NOT_FOUND` (missing, unverified, deleted, or they blocked you), `YOU_BLOCKED_USER`, `CLIENT_MESSAGE_ID_CONFLICT` (the id was already used for another receiver), `RATE_LIMITED` (60 per minute per user, `details.retryAfterSeconds`), `TOKEN_EXPIRED`, `SESSION_REVOKED`, `INTERNAL_ERROR` |
| `new_message` | server → client | `{ message }` | the receiver's sockets and the sender's **other** sockets. The sending socket gets the ack instead. Not sent again for a `duplicate` | — |
| `typing` | client → server | `{ receiverId, isTyping }` | — | optional ack `{ ok: true }` or an error: `VALIDATION_ERROR`, `CANNOT_MESSAGE_SELF`, `USER_NOT_FOUND`, `YOU_BLOCKED_USER`, `RATE_LIMITED` (10 per 5 seconds per socket), `TOKEN_EXPIRED` |
| `user_typing` | server → client | `{ userId, isTyping }` | the receiver's sockets. Not stored | — |
| `online_friends` | server → client | `{ userIds }` | the connecting socket, right after connect: your friends who are online, minus block relations | — |
| `user_online` | server → client | `{ userId }` | your friends (minus block relations), when your **first** socket connects | — |
| `user_offline` | server → client | `{ userId, lastSeenAt }` | the same audience, when your **last** socket disconnects. Not sent while the server shuts down | — |

`message` is `{ _id, senderId, receiverId, content, clientMessageId, readAt, createdAt }` (ids as strings, dates as ISO strings). An event sent without an ack callback still runs; its errors are only logged. Anyone active and verified who isn't in a block relation with you (either way) can receive your messages, private accounts included. A block hides the conversation and its history while it lasts and makes sending fail; unblocking shows them again.

### Known limits

- **Single instance**: rooms and presence live in the memory of one process. Running several instances needs `@socket.io/redis-adapter`, sticky sessions and presence stored in Redis (not built).
- **Presence isn't corrected live**: an unfriend or a block while both users are online sends no `user_offline`; the next connect or disconnect is correct.
- **A revoked session stops the socket at its next `send_message`** or when its access token expires, not instantly. Typing checks only the token expiry.
- No push notification for messages, and no read-receipt event (read state is `markConversationRead` on GraphQL).

## Response cache

Some GET endpoints are cached in Redis per viewer (anonymous viewers share one entry per URL). Every response from a cached endpoint carries `X-Cache: HIT` or `X-Cache: MISS`; any other endpoint sends no `X-Cache` header, and neither does a cached endpoint while Redis is down. Only `200` responses without `Set-Cookie` and at most 256 KB are stored. A change that affects a response (profile, follow, friend, block, post, comment or reply) invalidates it at once, so the TTL is only an upper bound.

| Endpoint | TTL |
| --- | --- |
| GET `/api/users/:userId` | 120s |
| GET `/api/users/:userId/followers`, `/following`, `/friends` | 60s |
| GET `/api/users/:userId/mutual-friends` | 120s |
| GET `/api/users/suggestions` | 300s |
| GET `/api/posts` (your posts) | 60s |
| GET `/api/posts/:postId`, `/api/posts/:postId/comments` | 60s |
| GET `/api/comments/:commentId`, `/api/comments/:commentId/replies` | 60s |

Never cached: `/api/auth/*`, `/api/users/me*`, search, `/api/users/username/:userName`, `/api/users/:userId/posts`, `/api/users/:userId/friendship`, `/api/feed`, `/api/friends*`, `/api/blocks`, `/api/notifications/*`, `/health`, the webhook, `/graphql`, Socket.io and every non-GET route.

## S3 upload trigger (Lambda)

`lambda/s3-upload-trigger/index.ts` handles S3 `ObjectCreated` events and calls `/api/users/profile-picture/webhook`, so a presigned upload is applied even if the app never calls `/confirm`. Build it with `npx tsc -p lambda/s3-upload-trigger`, rename `dist/index.js` to `index.mjs`, and set `API_URL`, `UPLOAD_WEBHOOK_SECRET` and `S3_KEY_PREFIX` on the function. The API must be reachable from the internet for this.
