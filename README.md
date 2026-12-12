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

Stored in-app for 90 days. Types produced today: `FOLLOW`, `FOLLOW_REQUEST`, `FOLLOW_ACCEPTED`, `COMMENT` (top-level comments, to the post owner) and `NEW_LOGIN`. Senders in a block relation are hidden. Never cached.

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

Never cached: `/api/auth/*`, `/api/users/me*`, search, `/api/users/username/:userName`, `/api/users/:userId/posts`, `/api/users/:userId/friendship`, `/api/feed`, `/api/friends*`, `/api/blocks`, `/api/notifications/*`, `/health`, the webhook and every non-GET route.

## S3 upload trigger (Lambda)

`lambda/s3-upload-trigger/index.ts` handles S3 `ObjectCreated` events and calls `/api/users/profile-picture/webhook`, so a presigned upload is applied even if the app never calls `/confirm`. Build it with `npx tsc -p lambda/s3-upload-trigger`, rename `dist/index.js` to `index.mjs`, and set `API_URL`, `UPLOAD_WEBHOOK_SECRET` and `S3_KEY_PREFIX` on the function. The API must be reachable from the internet for this.
