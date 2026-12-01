# Assignment 3 Plan

Status: planning only. No code has been changed. Every path is relative to the repo root.

---

## 1. Audit

### 1.1 Answers to the specific checks

| Question | Answer |
| --- | --- |
| Is there a `withCache` middleware? | **No.** Nothing in `src/` caches responses. Redis is used only by `lib/middleware/rate-limit.ts` and `modules/auth/service/login-lock.service.ts`. |
| Do comments have replies? | **No.** `modules/comment/model/comment.model.ts` has no `parentId` or `repliesCount`. Every comment is top-level. |
| How is the comment push sent today? | `CommentService.create` (`modules/comment/service/comment.service.ts:111`) calls `notifyUserInBackground(post.userId, …)` from `lib/notification/notification.ts`. That module reads tokens with `userRepository.getPushTokens`, sends through `FirebaseProvider.send` and removes the tokens Firebase rejects. Nothing is stored. There is no settings check and no block check. The post owner is skipped only when they wrote the comment themselves. |
| How are FCM tokens stored and added? | `User.fcmTokens: string[]` (`select: false`, no index). `POST /api/users/me/devices` → `UserService.registerDevice` → `UserRepository.addPushToken`, which runs two separate updates: `$pull` the token, then `$push {$each:[token], $slice:-10}`. It isn't atomic. The token isn't removed from other users. It isn't linked to a session. `DELETE /me/devices` pulls it. |
| How does logout work? | `POST /api/auth/logout` → `AuthService.logout(sessionId)` deletes the `Session` document and the controller clears both cookies. The access JWT is checked against the session on every request (`auth.guard.ts` `sessionRepository.isActive`), so a deleted session is rejected right away. **FCM tokens aren't touched**, so a logged-out device keeps getting pushes. The same is true for logout-all, revoke-session, reset-password and change-password. |

### 1.2 Per area

**Bootstrap (`src/server.ts`, `src/app.ts`, `src/route.ts`)**
- Exists:
  - The HTTP server and DB + cache connect run in parallel.
  - Graceful shutdown on SIGINT/SIGTERM, with a 10s hard exit.
  - `unhandledRejection` is logged. `uncaughtException` is logged and then shuts the server down.
  - helmet, cors, JSON body limit of 100kb, correlation id, 404 handler, global error handler.
- Risky:
  - `server.close()` waits for idle keep-alive sockets, so shutdown usually runs into the 10s timer.
  - In-flight background tasks are dropped on shutdown.
  - Routers are module-level constants, so they're built at import time. Tests can't swap dependencies before the routes resolve them.

**Config (`lib/config/env.ts`)**
- Exists: a zod schema that exits on invalid env. It also checks that the Firebase vars and the email provider vars come as complete sets.
- Missing: `REDIS_KEY_PREFIX`. The prefix is hardcoded as `"social:"` in `lib/cache/cache.ts:6`.

**DB (`lib/db/*`)**
- Exists:
  - `AbstractRepository<T>`.
  - The connection keeps the SRV DNS fix.
  - `strictQuery`.
- Missing:
  - Transactions. No code uses sessions.
  - The `.env.example` `DB_URL` is a standalone local mongod, and a standalone mongod **can't run transactions** (see 7.5).

**Errors (`lib/errors/*`)**
- Exists:
  - `AppError` and its helpers.
  - The handler maps 11000 → 409, CastError → 400, ValidationError → 400, bad JSON → 400, too large → 413.
  - Unknown errors → 500, with the stack shown only outside production.
- Half done:
  - Validation errors have no `details`. `validate()` joins all messages into `message`.
  - JWT and Multer errors are mapped only inside `auth.guard.ts` and `multer.ts`. The global handler has no fallback for them.
  - There's no ZodError or BSONError mapping.
- Broken:
  - The handler doesn't check `res.headersSent`.
  - `notFoundHandler` and `uploadWebhookGuard`'s 404 leave out `correlationId`, which the error shape requires.

**Validation (`lib/validation/*`, `modules/*/dto`)**
- Exists:
  - Every controller calls `validate(schema, req.x)`.
  - ObjectId params are validated in every controller that takes one.
  - Multipart helpers.
- To change: validation moves to a route middleware (decision).

**Cache (`lib/cache/cache.ts`, `pkg/cache/*`)**
- Exists:
  - `ICacheProvider` with ioredis and Upstash implementations.
  - Fails open when Redis isn't ready.
- Missing:
  - A configurable prefix.
  - Multi-get.
  - Prefix delete, which test cleanup needs.
  - Response caching.

**Cloud / media (`lib/cloud/init.ts`, `lib/media/*`, `pkg/cloud/*`)**
- Exists:
  - S3 provider.
  - Signed URLs with a 2h TTL, signed on the hour, so every URL is valid for at least 1h.
  - Magic-byte checks.
  - Rollback of partial uploads.
  - Background delete.
- Risky:
  - `getObjectInfo` relies on HeadObject returning 404. With a least-privilege IAM policy that has no `s3:ListBucket`, S3 returns **403** for a missing key, and `confirm` then fails with a 500 (see 7.11).

**Email (`lib/email/*`)**
- Exists: nodemailer and Mailjet providers, `sendEmail`, `sendEmailInBackground`.
- Risky: `lib/email/templates/email.templates.ts` imports `OtpPurpose` from `modules/auth/enum`, which is a third lib → modules import.

**Notifications (`lib/notification/notification.ts`, `pkg/notification/*`)**
- Exists:
  - The Firebase multicast provider, which batches 500 tokens at a time and reports invalid tokens.
  - `notifyUserInBackground`.
- Missing:
  - A notification collection, notification types, settings, block checks and endpoints.
- Broken / risky:
  - `lib/notification/notification.ts` imports `userRepository` from `modules/`.
  - `messaging/invalid-argument` counts as an invalid token, but Firebase also returns it for a bad payload. A payload bug would then delete every token the user has.

**Auth module (`modules/auth/*`)**
- Exists:
  - Register with an email OTP (HMAC hash, cooldown, attempts).
  - Login with timing-safe burn and a Redis lockout.
  - Google login.
  - Refresh rotation with reuse detection.
  - Sessions list and revoke, forgot/reset password.
- Half done: `repository/auth.repository.ts` is an empty file.
- Broken: see mistakes M1 (Google pre-account takeover) and M2 (FCM tokens survive logout).
- Rename: `dto/dto.ts` → `dto/auth.dto.ts`.

**User module (`modules/user/*`)**
- Exists:
  - Profile, settings (private, email notifications), password change.
  - Profile picture: multipart upload, presigned upload, confirm, Lambda webhook.
  - Devices.
  - Follow, unfollow, follow requests, remove follower.
  - Follower/following lists with the private-account rule.
  - Prefix search, suggestions (friends of friends, then popular users).
- Broken / risky:
  - Counter `$inc`s aren't guarded.
  - Follow writes and counter updates aren't atomic.
  - `acceptAllPending` races.
  - Search can't use the index.
  - See M3–M7.

**Post module (`modules/post/*`)**
- Exists:
  - CRUD with up to 4 attachments.
  - Visibility public / followers / only_me.
  - The private-account rule.
  - `allowsComments`.
  - Soft delete that cascades to comments and their S3 files.
- Missing:
  - Any feed: no home feed, and no list of another user's posts.
  - Block rules.

**Comment module (`modules/comment/*`)**
- Exists:
  - Create with an optional image, list with page + sort, get, edit, delete by the comment owner or the post owner.
  - `commentsCount` changes through a guarded `$inc`.
  - Push to the post owner.
- Missing:
  - Replies, block rules, stored notifications.
- Risky: the comment insert and the counter `$inc` aren't atomic.

**Lambda (`lambda/s3-upload-trigger/index.ts`)**
- Fine as it is. It calls the webhook for profile keys. No change is needed.

**Stateless server**
- Confirmed:
  - No in-memory session or user state.
  - Rate limits and login locks live in Redis.
  - Uploads go to per-request temp files that are cleaned up when the response closes.
- The only process-local state is fire-and-forget tasks, which are best-effort by design. Phase 1 adds a drain on shutdown.

**Docs**
- `docs/requirements.md` is a brainstorm list.
- `docs/db-design.md` already sketches `Comment.parentId`, which matches the reply design below.
- `README.md` is current for the existing endpoints.

---

## 2. Mistakes found in the existing code

Ordered by severity. Each one gets a regression test in the phase that fixes it.

| # | File | Problem | Fix | Phase |
| --- | --- | --- | --- | --- |
| M1 | `modules/auth/service/auth.service.ts:158` `loginWithGoogle` | Google login links to an existing **unverified** local account and marks it verified, but keeps that account's password. An attacker who registers the victim's email first keeps a working password after the victim signs in with Google (pre-account takeover). | When the existing account is `!isVerified`, unset `password`, set `provider: GOOGLE` and revoke all its sessions before issuing the login. | 1c |
| M2 | `auth.service.ts` logout / logoutAll / revokeSession / resetPassword, `user.service.ts` changePassword, `token.service.ts` reuse revoke | Revoking a session leaves that device's FCM token on the user, so logged-out devices still get pushes. | Store `fcmToken` on `Session`. `SessionService.revoke*` pulls the tokens of the revoked sessions. | 2 |
| M3 | `modules/user/repository/user.repository.ts:131` `addPushToken` | Two non-atomic updates. The token stays on any other account that used the same device (privacy leak). | Pull it from other users and sessions, then one atomic pipeline update, in a transaction (see 3.3). | 2 |
| M4 | `user.repository.ts:66,73` `incrementCounters`, `incrementFollowingForMany` | Unguarded `$inc` can push `followersCount` and `followingCount` below 0. Schema `min: 0` doesn't run on `$inc`. | Use a floored pipeline update, `$max: [0, $add]` (`lib/db/counters.ts` helper). Apply it to every counter, including post and comment counters. | 1c |
| M5 | `modules/user/service/follow.service.ts` follow / unfollow / removeFollower / acceptRequest | The follow document write and the two counter updates are separate operations. A failure in between leaves the counts wrong for good. | Run each in `runInTransaction`. | 1c |
| M6 | `modules/user/repository/follow.repository.ts:88` `acceptAllPending` | Re-reads the accepted rows by `acceptedAt` equality, so a concurrent unfollow or a request accepted in the same millisecond makes the counts drift. | In one transaction: read the pending ids, run `updateMany` on those ids, and count with `modifiedCount`. | 1c |
| M7 | `user.repository.ts:88` `search` | `$regex` with `$options: "i"` can't use the `userName` index. Usernames are stored lowercase and the query is lowercased, so the flag isn't needed. Each search scans the whole collection. | Drop `"i"`. The anchored `^prefix` then uses the unique index. | 1c |
| M8 | `pkg/notification/firebase.ts:16` | `messaging/invalid-argument` counts as an invalid token, so a payload bug deletes every token. | Treat `invalid-argument` as a token error only when the other tokens in the same batch succeeded. | 2 |
| M9 | `lib/errors/error.handler.ts` | No `headersSent` guard, no JWT/Multer/Zod/BSON fallback, and the 404 handlers have no `correlationId`. | See 3.6. | 1c |
| M10 | `lib/validation/validation.ts` | `VALIDATION_ERROR` has no `details`. | Add `details.issues: [{ path, message }]`. Keep `message` as it is (additive). | 1b |
| M11 | `lib/middleware/auth.guard.ts`, `lib/notification/notification.ts`, `lib/email/templates/email.templates.ts` | lib → modules imports, which risks circular imports. | DI (auth guard), moving to `modules/notification` and `modules/auth/templates`. | 1b |
| M12 | `src/server.ts` shutdown | Keep-alive sockets hold `server.close()` open, and background tasks are dropped. | Call `server.closeIdleConnections()` and `await background.drain(5s)` before disconnecting. | 1c |
| M13 | `modules/auth/repository/auth.repository.ts` | Empty file. | Delete it. | 1b |
| M14 | `follow.repository.ts` `listBy` | `total` counts rows whose user is deleted, but `populate` filters those rows out. This is latent, because nothing sets `isDeleted` on users yet. | Note only. Fix it when account deletion exists (see Q3). | — |

---

## 3. Final design

### 3.1 DI (tsyringe)

- Dependencies: `tsyringe`, `reflect-metadata`.
- `tsconfig.json`: `experimentalDecorators: true`, `emitDecoratorMetadata: true`. I checked that the installed TS 7.0.2 emits `__decorate`, `__param` and `design:paramtypes` with these flags.
- Every constructor param uses `@inject(TOKENS.x.Y)`. This is required, not a style choice: `tsx` (dev) and vitest compile with esbuild, which **doesn't emit decorator metadata**. Explicit `@inject` on every param means tsyringe never needs `design:paramtypes`.
- **pkg classes** stay decorator-free, so `pkg/` doesn't depend on tsyringe. The container registers them with `instanceCachingFactory(() => new S3CloudProvider(env.s3…))`.
- **lib and modules classes** use `@injectable()` and are registered with `container.registerSingleton(TOKEN, Class)`.
- `lib/di/container.ts` exports `registerDependencies(c = container)`. It's called once in `server.ts`, after `import "reflect-metadata"` on line 1, and once in the test bootstrap.
- Tests override a provider in one line before building the app: `c.register(TOKENS.providers.Notification, { useValue: fakePush })`.
- Routes become factories (`buildPostRouter(c: DependencyContainer): Router`):
  - `route.ts` exports `buildApiRouter(c)`.
  - `app.ts` exports `createApp(c = container)`.
  - Controllers, guards, rate limiters and the cache middleware are resolved inside the factories.
- Nothing in `src/` calls `new` on an injectable or exports an instance.
- Views that need signed URLs move out of free functions into injectables:
  - `toPublicUser` and `toUserJSON` → `UserMapper`.
  - `fileUrl`, `storeFiles`, `toAttachmentView(s)`, `deleteFilesInBackground`, `buildObjectKey`, `isKeyInFolder` → `MediaService`.
- The pure helpers stay plain functions: hash, string, time, pagination, form-data, username, otp, request-meta, cookies, cursor, `runInTransaction`.
- `logger` and `env` stay plain module imports, as CLAUDE.md requires.
- **Firebase off:** when Firebase isn't configured, the container registers `NoopNotificationProvider` (in `pkg/notification/noop.ts`), so `TOKENS.providers.Notification` always resolves.

#### Full TOKENS list (`lib/di/tokens.ts`, `as const`, each a `Symbol("Name")`)

| Group | Token | Implementation | File |
| --- | --- | --- | --- |
| providers | `Cloud` | `S3CloudProvider` as `ICloudProvider` | `pkg/cloud/s3.cloud.ts` |
| | `Cache` | `RedisCacheProvider` \| `UpstashCacheProvider` as `ICacheProvider` | `pkg/cache/*` |
| | `Mail` | `NodemailerProvider` \| `MailjetProvider` as `MailProvider` | `pkg/email/*` |
| | `Notification` | `FirebaseProvider` \| `NoopNotificationProvider` as `INotificationProvider` | `pkg/notification/*` |
| | `GoogleVerifier` | `GoogleIdTokenVerifier` as `IIdTokenVerifier` | `pkg/auth/google.ts` (moved from `lib/utils/google-auth.ts`) |
| repositories | `User`, `Follow`, `Session`, `Otp`, `Post`, `Comment`, `Notification`, `FriendRequest`, `FriendList`, `Block` | one class each | `modules/*/repository/*` |
| services | `Auth`, `Token`, `Otp`, `LoginLock`, `Session` | | `modules/auth/service/*` |
| | `User`, `Follow`, `ProfilePicture`, `Device`, `Access` | | `modules/user/service/*` |
| | `Post`, `Feed` | | `modules/post/service/*` |
| | `Comment` | | `modules/comment/service/*` |
| | `Notification`, `Push` | | `modules/notification/service/*` |
| | `Friend` | | `modules/friend/service/*` |
| | `Block` | | `modules/block/service/*` |
| controllers | `Auth`, `User`, `Post`, `Comment`, `Notification`, `Friend`, `Block` | | `modules/*/controller/*` |
| utils | `Background` | `BackgroundRunner` (`run`, `drain`) | `lib/utils/background.ts` |
| | `Email` | `EmailService` (`send`, `sendInBackground`) | `lib/email/email.service.ts` |
| | `Media` | `MediaService` | `lib/media/media.service.ts` |
| | `UserMapper` | `UserMapper` | `modules/user/mapper/user.mapper.ts` |
| | `AuthGuard` | `AuthGuard` (`.required`, `.optional` handlers) | `lib/middleware/auth.guard.ts` |
| | `RateLimiter` | `RateLimiter` (`.limit(options)` returns a middleware) | `lib/middleware/rate-limit.ts` |
| | `ResponseCache` | `ResponseCache` (`.withCache(options)`, `.bump(...)`) | `lib/cache/response-cache.ts` |

That's 5 + 10 + 17 + 7 + 7 = 46 tokens, with no string tokens. A unit test checks that every token resolves and that no two tokens share a description.

**Dependency graph (no cycles):**
- AccessService → Follow, FriendList and Block repositories.
- NotificationService → Notification repository, User repository, AccessService, PushService, UserMapper, Background.
- FollowService → AccessService, NotificationService.
- UserService → FollowService.
- AuthService → UserService, SessionService, NotificationService.
- PostService → AccessService.
- FeedService → PostService.
- CommentService → PostService, NotificationService.
- FriendService → AccessService, NotificationService.
- BlockService → repositories only.

No service needs a service that depends back on it.

**Removed:**
- `lib/cloud/init.ts`: the factory goes into the container and the helpers go into `MediaService`.
- `lib/cache/cache.ts`: the factory goes into the container.
- `lib/email/email.ts`: replaced by `EmailService`.
- `lib/notification/notification.ts`: replaced by `PushService` in `modules/notification`.

### 3.2 Validation middleware

- `lib/validation/validate.middleware.ts`: `validate({ body?, params?, query? })`.
  - It parses each part with `safeParse`.
  - On failure it throws `AppError(400, VALIDATION_ERROR, details.issues)`. `message` keeps today's joined text.
  - On success it stores the result in `req.validated = { body, params, query }` and the schemas in `req.validatedSchemas`.
  - `req.query` and `req.body` are never assigned.
- **Typed read, one way everywhere:** `input(req, "params", userIdParamsSchema)` returns `z.output<typeof schema>`.
  - The schema argument gives the type.
  - At runtime the helper checks that it's the same schema object the route registered, and throws a 500 `VALIDATION_NOT_WIRED` otherwise. Any wrong wiring then fails in the first test that hits the route.
- `src/types/express.d.ts` adds the `validated?` and `validatedSchemas?` fields.
- **Order on routes:** `guard → rateLimit → uploadFiles → validate → withCache → controller`. Multipart bodies are validated after multer.
- **Coverage:**
  - Every route with input gets a schema. Every `:userId`, `:postId`, `:commentId`, `:sessionId` and `:notificationId` is validated with `objectIdSchema`. `:userName` uses `userNameSchema`.
  - Routes without input (`GET /me`, `POST /logout`) get no validate call.
  - `/refresh-token` keeps `.strict()` on the body.
- Controllers keep their arrow-function methods. They only call `input()`, the service, and `res.json`.

### 3.3 FCM tokens and login notification

- **Model changes:**
  - `Session.fcmToken?: string`, with a sparse index `{ fcmToken: 1 }`.
  - `User` gets the index `{ fcmTokens: 1 }`. It's multikey, which makes the cross-user pull cheap.
  - `User.settings.pushNotifications: boolean`, default true. The settings dto and response get the field (additive).
- **Input:** `loginSchema` and `googleLoginSchema` take an optional `fcmToken` (string, 20–4096 chars).
- **`DeviceService.attach(userId, sessionId, token)` runs in one transaction:**
  1. `User.updateMany({ fcmTokens: token, _id: { $ne: userId } }, { $pull: { fcmTokens: token } })`
  2. `Session.updateMany({ fcmToken: token, _id: { $ne: sessionId } }, { $unset: { fcmToken: 1 } })`
  3. One atomic pipeline update on the user:
     `[{ $set: { fcmTokens: { $slice: [ { $concatArrays: [ { $filter: { input: { $ifNull: ["$fcmTokens", []] }, cond: { $ne: ["$$this", token] } } }, [token] ] }, -10 ] } } }]`
  4. `Session.updateOne({ _id: sessionId }, { $set: { fcmToken: token } })`
- **Why the pipeline and not `$addToSet` + trim:**
  - `$addToSet` can't be combined with `$slice` in one update, so it needs a second write. Concurrent logins between the two writes can leave more than 10 tokens.
  - `$addToSet` leaves an existing token where it is. A device that logs in again isn't marked "newest" and can be trimmed first.
  - The pipeline dedups, moves the token to the end and trims to the newest 10 in one atomic write.
  - CLAUDE.md's "arrays that act as sets" rule gets a note for this one capped, ordered set.
- **`POST /users/me/devices`** calls the same `attach` with the current `sessionId`. Same response.
- **`DELETE /users/me/devices`:** pull from the user, and unset it on that user's sessions.
- **Session revocation:** `SessionService.revoke(filter)` reads the `fcmToken`s of the matching sessions, deletes the sessions, then `$pull`s those tokens from the user. It's used by:
  - logout, logout-all, revoke-session
  - reset-password, change-password (other sessions)
  - refresh-reuse revoke
- **Firebase-rejected tokens:** `PushService` pulls them from the user and unsets them on sessions.
- **Login notification:**
  - After a successful login, `AuthService` (in `issueLogin`) calls `notificationService.notifyInBackground({ type: NEW_LOGIN, recipientId: user, senderId: null, targetType: SESSION, targetId: sessionId, excludeTokens: [fcmToken] })`.
  - The notification is stored in the background, then pushed to every other token (if `pushNotifications` is on).
  - Login never awaits it.
  - If `attach` fails, the error is logged and login still succeeds.

### 3.4 Notifications module (`modules/notification/`)

**Model `Notification`**

| Assignment name | Field | Type |
| --- | --- | --- |
| notification id | `_id` (returned as `_id`, see 7.4) | ObjectId |
| recipient | `recipientId` | ObjectId, required |
| sender | `senderId` | ObjectId \| null (null = system) |
| type | `type` | enum `FOLLOW, FOLLOW_REQUEST, FOLLOW_ACCEPTED, FRIEND_REQUEST, FRIEND_ACCEPTED, COMMENT, REPLY, NEW_LOGIN` |
| target | `targetType` + `targetId` | `targetType` enum `USER, POST, COMMENT, SESSION` + ObjectId |
| — | `postId` | ObjectId, optional (COMMENT/REPLY deep link, see 7.3) |
| isRead | `isRead` | boolean, default false |
| createdAt | `createdAt` | Date (`timestamps: { createdAt: true, updatedAt: false }`) |

**Indexes:**
- `{ recipientId: 1, createdAt: -1, _id: -1 }`. This is the decided index with `_id` added as the cursor tie-break.
- `{ recipientId: 1, isRead: 1 }`.
- `{ createdAt: 1 }` with `expireAfterSeconds: 7776000` (90 days).
- `{ recipientId: 1, senderId: 1, type: 1, targetId: 1 }`, used for upserts and cleanup.

**Target per type:**

| Type | Target |
| --- | --- |
| FOLLOW, FOLLOW_REQUEST, FOLLOW_ACCEPTED, FRIEND_REQUEST, FRIEND_ACCEPTED | USER / sender id |
| COMMENT | COMMENT / comment id, plus `postId` |
| REPLY | COMMENT / reply id, plus `postId` |
| NEW_LOGIN | SESSION / session id |

**NotificationService** is the only writer.
- `notifyInBackground(input | input[])` runs through `BackgroundRunner`. It never throws into the caller.
- **Rules, in order:**
  1. Drop recipients equal to the sender.
  2. Dedup recipients within one action; REPLY beats COMMENT.
  3. Drop pairs where a block exists in either direction (`AccessService.isBlockedEitherWay`).
  4. Store the notification.
  5. Push only if the recipient's `settings.pushNotifications` is on and they have tokens, minus `excludeTokens`.
- **Repeat-proof types:**
  - FOLLOW, FOLLOW_REQUEST and FRIEND_REQUEST upsert on `(recipient, sender, type, targetId)`. The upsert resets `isRead=false` and `createdAt=now`.
  - The push goes out only when the upsert inserted a new document, so follow/unfollow spam doesn't spam pushes.
- **`remove({ recipientId, senderId, type, targetId })`** is called when:
  - a follow request is cancelled, declined or accepted (FOLLOW_REQUEST);
  - a friend request is cancelled, declined or accepted (FRIEND_REQUEST);
  - a comment or reply is deleted (COMMENT/REPLY, matched by `targetId`).
  - A block removes every notification between the two users, in the background.
- **Push payload `data`:** `{ notificationId, type, targetType, targetId, postId? }`. All values are strings, as FCM requires.

**Endpoints** (all `authGuard`, owner only, never cached):

| Method | Path | Validation | Response `data` |
| --- | --- | --- | --- |
| GET | `/api/notifications?cursor=&limit=` | `cursorPaginationSchema` (limit 1..50, default 20; cursor is base64url `{t,id}`) | `[{ _id, type, isRead, createdAt, sender: PublicUser \| null, target: { type, id, postId? } }]` + `pagination: { nextCursor, hasNextPage }`. Senders now in a block relation are filtered out. |
| GET | `/api/notifications/unread-count` | — | `{ count }` |
| PATCH | `/api/notifications/read-all` | — | `{ updated }` |
| PATCH | `/api/notifications/:notificationId/read` | params | `{ _id, isRead: true }`; 404 `NOTIFICATION_NOT_FOUND` if missing or not owned |
| DELETE | `/api/notifications/:notificationId` | params | 200; 404 if missing or not owned |

### 3.5 Comments and replies

**Model changes (`Comment`):**
- `parentId: ObjectId | null`, default null.
- `repliesCount: number`, default 0, top-level comments only.
- `replyToUserId?: ObjectId`, set when someone replies to a reply, so the UI can show "replying to @x".
- Existing documents have no `parentId`. `{ parentId: null }` also matches a missing field, so **no migration is needed**.

**Indexes:**
- Replace `{ postId:1, isDeleted:1, createdAt:-1 }` with `{ postId: 1, parentId: 1, isDeleted: 1, createdAt: -1, _id: -1 }`.
- Add `{ parentId: 1, isDeleted: 1, createdAt: 1, _id: 1 }`.
- Keep `{ userId: 1, createdAt: -1 }`.

**Endpoints:**

| Method | Path | Auth | Validation | Response |
| --- | --- | --- | --- | --- |
| POST | `/api/posts/:postId/comments` | auth + rate limit + image upload | params, body `{ content }` | 201 CommentView (unchanged) |
| GET | `/api/posts/:postId/comments?page&limit&sort` | optional | params, query | **top-level only**, each with `repliesCount` |
| POST | `/api/comments/:commentId/replies` | auth + the same `create-comment` limit + image upload | params, body `{ content }` | 201 CommentView with `parentId`, `replyTo` |
| GET | `/api/comments/:commentId/replies?page&limit` | optional | params, `paginationSchema` | oldest first; page-based |
| GET / PATCH / DELETE | `/api/comments/:commentId` | unchanged | params (+ body for PATCH) | works for comments and replies |

CommentView adds `parentId`, `repliesCount` and `replyTo: PublicUser | null`. All three are additive.

**Service rules:**
- **Reply target:**
  - If the target comment has a `parentId`, the reply attaches to that top-level comment and `replyToUserId` = the target's author.
  - Otherwise the target is the top-level comment.
- **Access:**
  - `postService.getViewablePost(actor, post)` must pass. It already has the block check (phase 4).
  - When `allowsComments=false`, only the post owner can comment or reply (403 `COMMENTS_DISABLED`).
  - Blocked either way with the top-level author or the replied-to author → 404 `COMMENT_NOT_FOUND`.
- **Counts:**
  - Every count change runs in a transaction and uses the floored pipeline update (M4).
  - Create comment: insert, then `post.commentsCount +1`.
  - Create reply: insert, then `parent.repliesCount +1`. The filter `{ _id, isDeleted:false }` must match, otherwise abort with a 404, so a parent deleted at the same moment can't get a reply. Then `post.commentsCount +1`.
  - Delete top-level comment:
    - Soft-delete it.
    - Collect the reply attachment keys, then soft-delete the replies (n).
    - `post.commentsCount -= 1 + n`, floored.
    - After commit, delete the S3 files with `deleteFilesInBackground` and remove the notifications.
  - Delete reply: soft-delete it, `parent.repliesCount -1`, `post.commentsCount -1`.
  - Post delete keeps today's cascade. `softDeleteByPost` already covers replies through `postId`.
- **Who can delete:** the comment or reply author, or the post owner (unchanged rule).
- **Notifications:**
  - **Comment:** COMMENT to the post owner.
  - **Reply:** the recipients are:
    - REPLY to the replied-to author;
    - REPLY to the top-level author;
    - COMMENT to the post owner.
  - Dedup the reply recipients and drop the actor. A REPLY recipient never also gets a COMMENT.
- **Lists:** comments and replies by users in a block relation with the viewer are filtered out of the query (`userId: { $nin: blockedIds }`). The `total` and `repliesCount` shown are the stored counts. That's documented, since it's the same thing other networks do.

### 3.6 Errors

`globalErrorHandler` final mapping:

| Error | Response |
| --- | --- |
| `AppError` | as is |
| `ZodError` (safety net, e.g. a service calling `.parse`) | 400 `VALIDATION_ERROR` + `details.issues` |
| Mongoose `CastError`, `BSONError` | 400 `INVALID_ID` |
| Mongo 11000 | 409 `DUPLICATE_KEY` (services still map known ones to their own codes, e.g. `USERNAME_TAKEN`) |
| Mongoose `ValidationError` | 400 `VALIDATION_ERROR` + `details.fields` |
| `MulterError` LIMIT_FILE_SIZE | 413 `FILE_TOO_LARGE`; other multer codes → 400 |
| body-parser `entity.too.large` / `entity.parse.failed` | 413 / 400 (unchanged) |
| `TokenExpiredError` / `JsonWebTokenError` | 401 `TOKEN_EXPIRED` / `INVALID_TOKEN` |
| unknown | 500 `INTERNAL_ERROR`, `message: "Something went wrong"`; `stack` only when `!isProduction`; never `details` |

- If `res.headersSent`, the handler calls `next(err)`.
- `notFoundHandler` and the webhook 404 add `correlationId`.
- **Shutdown:** see M12. `unhandledRejection` is logged and doesn't exit, which keeps today's behavior. `uncaughtException` is logged and then shuts down with exit code 1.

### 3.7 Friends (`modules/friend/`)

**`FriendRequest`** (pending requests only):
- Fields: `{ senderId, receiverId, pairKey, createdAt }`, where `pairKey = sortedIds.join(":")`.
- Indexes:
  - **unique `{ pairKey: 1 }`**
  - `{ senderId: 1, receiverId: 1 }`
  - `{ receiverId: 1, createdAt: -1, _id: -1 }`
  - `{ senderId: 1, createdAt: -1, _id: -1 }`
- Why `pairKey` and not only a unique `{senderId, receiverId}`: see 7.2.

**`FriendList`:**
- Fields: `{ userId (unique), friends: ObjectId[] }`, with `timestamps`.
- `friends` changes only through `$addToSet` and `$pull`.
- Cap: 5000. The cap is enforced atomically in the update filter: `{ userId, $expr: { $lt: [{ $size: "$friends" }, 5000] } }`.
- Both list documents are upserted (`$setOnInsert`) before the conditional `$addToSet`, so that update never upserts. If it matches nothing, the cap was reached, and the transaction aborts with 409 `FRIEND_LIMIT_REACHED`.

**Endpoints** (auth required. Mutations use rate limit `friend` 100/h.)

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/friends/requests/:userId` | 201 `{ status: "request_sent" }`, or 200 `{ status: "friends" }` when it accepted their pending request |
| POST | `/api/friends/requests/:userId/accept` | receiver only. 200 |
| POST | `/api/friends/requests/:userId/decline` | receiver only. 200 |
| DELETE | `/api/friends/requests/:userId` | cancel my outgoing request. 200 |
| GET | `/api/friends/requests/incoming?page&limit` | `[{ user, since }]` + page pagination |
| GET | `/api/friends/requests/outgoing?page&limit` | same |
| GET | `/api/friends?page&limit` | my friends, newest first |
| DELETE | `/api/friends/:userId` | unfriend, both sides, in a transaction |
| GET | `/api/users/:userId/friends?page&limit` | optional auth. Same privacy as followers (`PRIVATE_ACCOUNT` 403 unless self, follower or friend) |
| GET | `/api/users/:userId/friendship` | auth. `{ status: none \| request_sent \| request_received \| friends \| blocked }` |
| GET | `/api/users/:userId/mutual-friends` | auth. `{ count }` (one aggregate with `$setIntersection` over the two lists) |

The three `/users/:userId/*` routes live in `modules/user/route.ts` and resolve `TOKENS.controllers.Friend`.

**Rules for sending a request:**
- Self → 400 `CANNOT_FRIEND_SELF`. The target must be active and verified, otherwise 404.
- Run three checks with `Promise.all` and apply the results in this order:
  1. **Block:**
     - The target blocked me → 404 `USER_NOT_FOUND`.
     - I blocked the target → 403 `YOU_BLOCKED_USER`.
  2. **Friends:** already friends → 409 `ALREADY_FRIENDS`.
  3. **Pending request:**
     - Mine to them → 409 `FRIEND_REQUEST_EXISTS`.
     - Theirs to me → run the accept flow.
- No Redis for these checks.
- Check the cap for both users before inserting (fast fail). The atomic filter on accept is the real guarantee.
- **Insert:**
  - A duplicate on `pairKey` means the other user sent a request at the same moment. Re-read the request: theirs → accept it; mine → 409.
  - After commit, re-check blocks (see 3.8 race) and send FRIEND_REQUEST.

**Accept:**
- In a transaction:
  1. `findOneAndDelete({ senderId: other, receiverId: me })`, or 404 `FRIEND_REQUEST_NOT_FOUND`. Two accepts at the same moment: only one gets the document.
  2. Upsert both lists.
  3. Run both conditional `$addToSet` updates.
- After commit:
  - Send FRIEND_ACCEPTED to the sender.
  - Remove the FRIEND_REQUEST notification.
  - Bump the cache versions of both users.

**Decline and cancel:** delete the request and remove the FRIEND_REQUEST notification. No notification is sent.

**Unfriend:** a transaction that runs `$pull` on both lists. 404 `NOT_FRIENDS` if I don't have them.

**Friendship and follows:** friendship gives the same content access as an accepted follow (see 3.10). It doesn't create follow documents (Q2).

### 3.8 Blocks (`modules/block/`)

- **`Block`:** `{ blockerId, blockedId, createdAt }`.
- **Indexes:** unique `{ blockerId: 1, blockedId: 1 }`, `{ blockedId: 1, blockerId: 1 }`, `{ blockerId: 1, createdAt: -1, _id: -1 }` (for the list).

**Endpoints** (auth, rate limit `block` 60/h):

| Method | Path | Response |
| --- | --- | --- |
| POST | `/api/blocks/:userId` | 201. Self → 400 `CANNOT_BLOCK_SELF`; already blocked → 409 `ALREADY_BLOCKED`; unknown user → 404 |
| DELETE | `/api/blocks/:userId` | 200. Not blocked → 404 `NOT_BLOCKED`. Nothing is restored |
| GET | `/api/blocks?page&limit` | `[{ user: PublicUser, blockedAt }]` + page pagination |

**Block transaction:**
1. Insert the Block document.
2. Delete Follow documents in both directions. For each ACCEPTED one, apply the floored counter decrement to both users.
3. Delete the FriendRequest by `pairKey`.
4. `$pull` each user from the other's FriendList.

**After commit (background):** delete the notifications between them, and bump the cache versions of both users.

**Race between a block and a concurrent follow or friend request:** the two write different documents, so a transaction alone doesn't stop it. Follow and friend-request creation re-check for a block after their own commit, and undo themselves if one exists (write, then verify). Tests cover this.

**Where the block check goes** (`AccessService`):

| Feature | File | Behaviour |
| --- | --- | --- |
| Profile by id / username | `user.service.ts` `getProfileById/ByUserName` | they blocked me → 404; I blocked them → 403 `YOU_BLOCKED_USER` |
| Followers / following lists | `follow.service.ts` `listFollowers/listFollowing` | target in a block relation → 404; rows filtered `$nin blockedIds` |
| Follow / follow request | `follow.service.ts` `follow` | 404 / 403 as for profiles |
| Accept follow request | `follow.service.ts` `acceptRequest` | requester blocked → 404 |
| Incoming/outgoing follow requests | `follow.repository.ts` | filtered (also deleted by the block transaction) |
| Search | `user.repository.ts` `search` | `_id: { $nin: [self, ...blockedIds] }` |
| Suggestions | `user.service.ts` `suggestions` + `follow.repository.ts` `findFriendsOfFriends` | exclude blockedIds in both stages |
| Post by id (and therefore everything comment-related) | `post.service.ts` `getViewablePost` | either direction → 404 `POST_NOT_FOUND` |
| Comments / replies list | `comment.repository.ts` | `userId: { $nin: blockedIds }` |
| Comment / reply create | `comment.service.ts` | blocked with post owner → 404 (via getViewablePost); with parent or replied-to author → 404 |
| Notifications | `notification.service.ts` | never created between blocked users; list filters senders |
| Friend requests, accept, lists, mutual, status | `friend.service.ts` | see 3.7; status → `blocked` |
| Home feed | `feed.service.ts` | author set excludes blockedIds |
| Profile `relationship` fields | `user.service.ts` `buildProfile` | adds `friendship` (additive) |

**Not blocked (deliberate):** the post owner can still delete a blocked user's old comments on their posts, and a user can still delete their own comment on a blocked user's post. That's cleanup, not interaction.

### 3.9 Home feed

- **Endpoint:** `GET /api/feed?cursor=&limit=`. Auth required. Cursor-based, never cached. Lives in the post module: `PostController.feed` and `FeedService`.
- **Author set:**
  - me
  - plus the users I follow with ACCEPTED status
  - plus my friends
  - minus blockedIds (both directions)
  - minus inactive users
- **Filter:**
  ```
  { userId: { $in: authorIds }, isDeleted: false,
    $or: [ { userId: me }, { visibility: { $in: ["public", "followers"] } } ],
    ...cursorFilter }
  ```
  - Every author in the set except me is someone I follow or a friend, which is exactly the "followers" audience, private accounts included. So `only_me` is the only visibility to exclude for them.
  - Sort `{ createdAt: -1, _id: -1 }` and fetch `limit + 1`.
- **Cursor:** base64url of `{ t: createdAtMs, id }`. The filter is `{ $or: [{ createdAt: { $lt: t } }, { createdAt: t, _id: { $lt: id } }] }`. A malformed cursor returns 400.
- **Index:** replace `{ userId:1, isDeleted:1, createdAt:-1 }` with `{ userId: 1, isDeleted: 1, createdAt: -1, _id: -1 }`. Mongo walks each author's range in order and merges them (SORT_MERGE), so there's no in-memory sort.
- **Index on the follow side:** `{ follower: 1, status: 1, createdAt: -1 }` already exists. Friends come from one `FriendList` read.
- **Views:** authors are loaded once per page (`$in`), and posts go through `PostService.toView`.

### 3.10 Visibility rule (shared)

`AccessService.canSeeAudienceContent(viewer, author)` = the viewer is the author, or an accepted follower, or a friend, **and** there's no block either way. This rule is used by:
- `getViewablePost` (followers-only posts and private accounts)
- the follower/following/friends lists of a private account
- the home feed

### 3.11 withCache (`lib/cache/response-cache.ts`)

- **Middleware:** `responseCache.withCache({ name, ttl, scope: (req) => Promise<string[]> })`.
  - It runs only on GET, and only when `cacheProvider.isReady()`. Otherwise it skips.
  - **Key:** `cache:<name>:<viewerId|anon>:<versions joined>:<sha1(originalUrl normalized: sorted query)>`.
  - **Versions:**
    - `scope(req)` returns version keys such as `ver:user:<id>` and `ver:post:<id>`.
    - One `getMany` call reads all versions plus the entry candidate (missing version = 0).
    - On a hit it sends the stored JSON with `X-Cache: HIT`.
    - On a miss it wraps `res.json`. It stores only `statusCode === 200`, only without `Set-Cookie`, and only when the body is ≤ 256KB.
  - Any Redis error is logged at warn and the request continues uncached.
- **Invalidation:** `responseCache.bump(...versionKeys)` runs `INCR` and then `EXPIRE 86400` on each version key. It runs in the background and never fails the request.
  - Version keys outlive every entry, since the 24h key TTL is far above the 300s maximum entry TTL, so a reset version can't revive an old entry.
  - A read that builds a response while a write bumps the version stores it under the old version, so that entry is never read again. This race is safe by construction.
- **No URL-only keys:** every cached endpoint below is viewer-scoped. Views carry `isOwner`, `relationship`, `canDelete` and access decisions.
- **TTLs:** all ≤ 300s. Signed URLs are valid for at least 1h after signing, so a cached URL is always valid for at least 55 more minutes.
- **Scope lookups:** when the scope needs an id that isn't in the URL (a post's author, a comment's post), it reads it with a projection-only `_id` lookup. The author of a post and the post of a comment never change.

| Endpoint | TTL | Version keys | Bumped by |
| --- | --- | --- | --- |
| GET `/api/users/:userId` | 120s | user:target, user:viewer | profile/settings/picture update, follow/unfollow/accept/remove/accept-all, friend accept/unfriend, block/unblock (both users) |
| GET `/api/users/:userId/followers`, `/following` | 60s | user:target, user:viewer | same as above |
| GET `/api/users/:userId/friends` | 60s | user:target, user:viewer | same |
| GET `/api/users/:userId/mutual-friends` | 120s | user:target, user:viewer | friend accept/unfriend/block of either user |
| GET `/api/users/suggestions` | 300s | user:viewer | viewer follow/unfollow/block/friend changes |
| GET `/api/posts` (mine) | 60s | posts:viewer, user:viewer | post create/update/delete by the viewer, comment counts on their posts (bumps posts:author), viewer profile change |
| GET `/api/posts/:postId` | 60s | post:id, user:author, user:viewer | post update/delete, comment/reply create/delete, author profile/privacy/follow changes, block |
| GET `/api/posts/:postId/comments` | 60s | post:id, user:author, user:viewer | comment/reply create/update/delete on the post, post update (allowsComments) |
| GET `/api/comments/:commentId` | 60s | comment:id, post:postId, user:postAuthor, user:viewer | comment update/delete, reply create/delete under it |
| GET `/api/comments/:commentId/replies` | 60s | comment:id, post:postId, user:postAuthor, user:viewer | reply create/update/delete, parent delete |

**Accepted staleness:** comment authors' snippets (follower counts, picture) inside cached comment lists can be up to 60s old. Bumping every commenter on a profile change isn't worth it.

**Never cached:**

| Endpoints | Reason |
| --- | --- |
| all `/api/auth/*` | sessions and tokens |
| `/api/users/me*` | owner wants fresh data; includes settings and devices |
| `/me/follow-requests*`, `/api/friends/requests/*`, `/api/friends` (mine), `/api/users/:userId/friendship` | must be exact right after actions |
| `/api/blocks` | must be exact right after actions |
| all `/api/notifications/*` | real-time and per-user |
| `/api/feed` | fan-out invalidation is impossible to do cheaply, and cursor-based |
| `/api/users/search` | high-cardinality `q`, already rate-limited |
| `/api/users/username/:userName` | the id isn't known before the lookup, and a rename would serve the old profile under the old name |
| `/health`, webhook, all non-GET | — |

**Cost note:** on Upstash every cached GET costs 1–2 REST calls (`MGET` plus `SET` on a miss), each about 10–30ms. The benefit is skipping the DB reads, the follow/friend checks and the URL signing. Most of the gain comes from repeat views by the same viewer, such as refresh and back navigation.

### 3.12 Redis prefix and test isolation

- `REDIS_KEY_PREFIX` (default `social:`, regex `^[A-Za-z0-9:_-]+:$`) goes in `env.ts` and `.env.example`, and replaces the hardcoded `KEY_PREFIX`.
- `ICacheProvider` gets:
  - `getMany(keys)`, for `withCache`;
  - `deleteByPrefix(prefix)`: SCAN + DEL in batches of 500, used only by test cleanup.
- `connectDB` refuses to start when `NODE_ENV=test` and the database name doesn't contain `test`. This guard keeps the tests away from Atlas data.

### 3.13 AWS IAM (`docs/aws-iam.md`)

- **IAM user:** `social-app-api`, with programmatic access only and no console access.
- **Policy statements:**
  1. `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on `arn:aws:s3:::<bucket>/social-app/*`.
  2. `s3:ListBucket` on `arn:aws:s3:::<bucket>` with `Condition: StringLike s3:prefix "social-app/*"`. Without it, HeadObject on a missing key returns 403 instead of 404 and breaks `confirm` (see 7.11).
  3. No `s3:*`, no bucket policy changes, no other prefixes.
- **CORS on the bucket:** needed for presigned PUT from the browser (`PUT`, `Content-Type`, the app origins).
- **Access keys:**
  - Create them once, and put them only in `.env` and the deploy secrets.
  - Rotate them every 90 days.
  - The Lambda uses its own execution role, not this user.
- **Env names:** `S3_REGION`, `S3_BUCKET_NAME`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_KEY_PREFIX`, `S3_ENDPOINT` (empty for AWS), `S3_UPLOAD_URL_EXPIRES_SECONDS`.
- The doc includes the policy JSON with `<bucket>` placeholders and contains no real keys.

---

## 4. Phases

Every phase ends with `npm run build` and `npm test` green, plus a README and CLAUDE.md update for anything that changed.

### Phase 1a: Safety net (no behavior change)

- **Adds:**
  - `vitest.config.ts`: `pool: "forks"`, `fileParallelism: false`, `testTimeout: 20s`, `hookTimeout: 180s` for the first mongod download.
  - `tsconfig.test.json`
  - `test/setup/global-setup.ts`: starts a single-node `MongoMemoryReplSet` (wiredTiger) and exports its URI.
  - `test/setup/env.ts`: sets `NODE_ENV=test`, `DB_URL=<uri>/social-test`, `REDIS_KEY_PREFIX=social-test:<runId>:`, dummy S3, Firebase and mail values, and the secrets, before any app import.
  - `test/helpers/{app.ts, db.ts, users.ts, redis.ts}`
  - `test/fakes/{fake-cloud.provider.ts, fake-mail.provider.ts, fake-notification.provider.ts, fake-google.verifier.ts}`
  - `test/baseline/{auth, user, follow, post, comment}.test.ts`
- **Before DI:** the fakes are installed with `vi.mock` of the pkg classes (`pkg/cloud/s3.cloud.js`, `pkg/email/nodemailer.js`, `pkg/notification/firebase.js`) and of `lib/utils/google-auth.js`. Tests only see `test/helpers/app.ts`, which exposes `{ request, fakes, db }`. Phase 1b changes only that helper (7.1).
- **Test users:**
  - Most are created by a helper that inserts a verified user and issues tokens through the token service, which avoids the register/login rate limits.
  - The auth tests go through the real HTTP flow and read the OTP from the fake mailbox.
- **Changes:**
  - `package.json`: script `"test": "vitest run"`; dev deps `vitest`, `supertest`, `@types/supertest`, `mongodb-memory-server`.
  - `lib/config/env.ts` and `.env.example`: `REDIS_KEY_PREFIX`.
  - `lib/cache/cache.ts`: prefix from env.
  - `pkg/cache/{cache.interface,redis,upstash}.ts`: `deleteByPrefix`.
  - `lib/db/connection.ts`: the test-db guard.
  - CLAUDE.md "Commands".
- **Gate:** the baseline suite passes against today's code.

### Phase 1b: DI migration, validation middleware, dto rename (refactor only)

- **Adds:**
  - `lib/di/tokens.ts`, `lib/di/container.ts`
  - `lib/validation/validate.middleware.ts` (`validate`, `input`)
  - `lib/media/media.service.ts`, `lib/email/email.service.ts`
  - `pkg/auth/google.ts` + `pkg/auth/id-token.interface.ts`
  - `pkg/notification/noop.ts`
  - `modules/user/mapper/user.mapper.ts`
  - `modules/notification/service/push.service.ts`: today's `notifyUser` logic, injected.
  - `modules/auth/templates/auth.emails.ts`: OTP, locked and password-changed emails; the layout stays in lib.
- **Changes:**
  - `tsconfig.json` (decorator flags), `package.json` (`tsyringe`, `reflect-metadata`).
  - `src/server.ts` (`reflect-metadata` first, `registerDependencies`), `src/app.ts`, `src/route.ts`.
  - `lib/middleware/auth.guard.ts` and `lib/middleware/rate-limit.ts` become classes.
  - `lib/utils/background.ts` becomes `BackgroundRunner`.
  - `lib/validation/validation.ts`: `details`.
  - `src/types/express.d.ts`.
  - Every `modules/*/{route,controller,service,repository}`: the repositories take the Mongoose model through the constructor (registered with a factory) and keep `AbstractRepository`.
  - `modules/auth/dto/dto.ts` → `auth.dto.ts`.
  - `test/helpers/app.ts`: container overrides replace `vi.mock`.
- **Deletes:**
  - `lib/cloud/init.ts`, `lib/cache/cache.ts`, `lib/email/email.ts`, `lib/notification/notification.ts`, `lib/utils/google-auth.ts`
  - `modules/auth/repository/auth.repository.ts`
  - the OTP parts of `lib/email/templates/email.templates.ts`
- **CLAUDE.md:** rewrite "Instances / DI", update the Architecture paths, and add `input()` to the request flow.
- **Gate:** the **unchanged** baseline suite passes again, and a new `di.test.ts` passes (every token resolves, singletons are the same instance, no duplicate descriptions).

### Phase 1c: Errors and existing bug fixes

- **Adds:** `lib/db/transaction.ts` (`runInTransaction` with `session.withTransaction`, which retries on `TransientTransactionError`), `lib/db/counters.ts` (floored increment pipeline).
- **Changes:** `lib/errors/error.handler.ts`, `lib/middleware/webhook.guard.ts`, `src/server.ts` (M12), `auth.service.ts` (M1), `user.repository.ts` (M4, M7), `follow.service.ts` + `follow.repository.ts` (M5, M6), `post.repository.ts` + `comment.service.ts` (floored counters + transaction for comment create/delete).
- **Startup check:** `connectDB` logs an error and exits when the server reports no replica set (`hello.setName` missing and not mongos), because phases 1c–4 need transactions.
- **Gate:** the baseline suite plus `errors.test.ts` and one regression test per bug.

### Phase 2: Notifications, FCM flow, login notification

- **Adds:**
  - `modules/notification/{route.ts, errors.ts, enum/enum.ts, dto/notification.dto.ts, model/notification.model.ts, repository/notification.repository.ts, service/notification.service.ts, controller/notification.controller.ts}`
  - `modules/block/{model/block.model.ts, repository/block.repository.ts}`: model and repository only, so the block rule is real from day one (7.6).
  - `modules/user/service/access.service.ts` (block part), `modules/user/service/device.service.ts`, `modules/auth/service/session.service.ts`
  - `lib/utils/cursor.ts` (+ `cursorPaginationSchema` in `lib/validation/validation.ts`)
- **Changes:**
  - `session.model.ts`, `user.model.ts`, `user.interface.ts`, `user.dto.ts` (settings), `auth.dto.ts` (fcmToken)
  - `auth.service.ts`, `token.service.ts`, `auth.controller.ts`
  - `user.service.ts`, `user.controller.ts`, `user.repository.ts`
  - `follow.service.ts`: FOLLOW, FOLLOW_REQUEST and FOLLOW_ACCEPTED, plus cleanup on cancel, decline and accept.
  - `comment.service.ts`: the push moves to NotificationService.
  - `pkg/notification/firebase.ts` (M8)
  - `push.service.ts`, `route.ts`, `lib/di/*`, README, CLAUDE.md (notifications convention, FCM token rule).

### Phase 3: Comments and replies

- **Changes:**
  - `comment.model.ts` (fields, indexes), `comment.repository.ts` (listTopLevel, listReplies, softDeleteWithReplies)
  - `comment.service.ts`, `comment.controller.ts`, `comment.dto.ts`, `comment/route.ts`, `comment/errors.ts`
  - `post.repository.ts` (floored multi-step decrement)
  - README.

### Phase 4: Friends and blocks + block rules everywhere

- **Adds:**
  - `modules/friend/{route.ts, errors.ts, enum/enum.ts, dto/friend.dto.ts, model/friend-request.model.ts, model/friend-list.model.ts, repository/friend-request.repository.ts, repository/friend-list.repository.ts, service/friend.service.ts, controller/friend.controller.ts}`
  - `modules/block/{route.ts, errors.ts, dto/block.dto.ts, service/block.service.ts, controller/block.controller.ts}`
- **Changes:**
  - `access.service.ts`: full relation, `blockedIds`, `canSeeAudienceContent`.
  - `user.service.ts`: profile block rules, `friendship` field, search, suggestions.
  - `user/route.ts`: the 3 friend routes.
  - `follow.service.ts`, `follow.repository.ts`, `user.repository.ts`
  - `post.service.ts`: block plus the friend audience.
  - `comment.service.ts`, `comment.repository.ts`, `notification.service.ts`
  - `route.ts`, `lib/di/*`, README, CLAUDE.md (block and friend conventions).

### Phase 5: Home feed, withCache, IAM doc, final run

- **Adds:** `modules/post/service/feed.service.ts`, `lib/cache/response-cache.ts`, `docs/aws-iam.md`, `test/cache.test.ts`, `test/feed.test.ts`.
- **Changes:**
  - `post.model.ts` (index), `post.controller.ts` (`feed`), `post/route.ts` (exports `buildFeedRouter`)
  - `pkg/cache/*` (`getMany`)
  - every route file in the cache table, and every mutation service in the "Bumped by" column (`user`, `follow`, `profile-picture`, `post`, `comment`, `friend`, `block`)
  - `route.ts`, `lib/di/*`, README, CLAUDE.md (cache convention).
- **Gate:** the full suite, `npm run build`, and the lambda build.

---

## 5. Test scenarios

All tests use real HTTP (supertest) and assert on the in-memory Mongo replica set, the fakes (S3 objects, sent emails, pushes) and Redis keys under the test prefix. Cleanup runs per file: drop the DB, delete Redis keys by prefix, reset the fakes.

**Phase 1a baseline (current behavior):**

*Auth*
- Register:
  - Register sends an OTP email.
  - Duplicate email → 409 `USER_EXISTS`.
  - Weak password → 400.
- Verification:
  - Verify with a wrong code decrements `attemptsLeft`.
  - After 5 wrong codes → 429.
  - Login before verify → 403.
- Login:
  - Login sets cookies and creates a session document.
  - The 5th wrong password locks (Redis key exists).
- Refresh:
  - Refresh rotates.
  - Reusing an old refresh token revokes the session.
- Logout:
  - After logout the access token gets 401 `SESSION_REVOKED`.
  - logout-all deletes all sessions.
- Reset password revokes sessions.
- Google: a new user is created, an existing user is linked.

*User*
- Profile:
  - get/update me.
  - Duplicate username → 409.
  - Switching settings to public auto-accepts requests and fixes the counts.
- Password: change-password revokes the other sessions.
- Profile picture:
  - Multipart upload stores an S3 object and deletes the old one.
  - presign → confirm with a foreign key → 400.
  - Webhook without the secret → 401.
- Devices: add/remove device tokens.
- Search and suggestions:
  - Search by prefix excludes self.
  - Suggestions order.

*Follow*
- Public follow is 201 and the counts are +1.
- Private follow is 202 and pending.
- Accept/decline.
- Duplicate follow → 409.
- Unfollow and remove follower update the counts.
- A private account's followers list → 403 for strangers.

*Post*
- Create needs content or a file. A bad magic byte → 415. 5 files → 400.
- Visibility only_me → 404 for others, followers → 403.
- update:
  - Add/remove attachments, with S3 cleanup.
  - Updating someone else's post → 403.
- Delete cascades to the comments and their S3 files.

*Comment*
- Create increments `commentsCount` and pushes to the owner (fake), but not when the owner comments.
- When comments are off, only the owner can comment.
- Edit replaces the image and deletes the old one.
- Delete by the post owner is allowed, by a third user → 403. The count decrements.

**Phase 1b:**
- The same suite runs unchanged.
- `di.test.ts`:
  - all 46 tokens resolve;
  - `resolve(X) === resolve(X)`;
  - swapping a provider with one `register` call is visible to `NotificationService`.
- A validation test for every route group:
  - A bad ObjectId param → 400 `VALIDATION_ERROR` with `details.issues[0].path`.
  - The query defaults are applied (`page=1`).
  - `req.query` isn't mutated.
  - `input()` with an unregistered schema → 500 `VALIDATION_NOT_WIRED`.

**Phase 1c:**
- Error mapping:
  - Error handler cases: bad JSON → 400, body too large → 413, multer limit → 413, forged JWT → 401, expired JWT → 401 `TOKEN_EXPIRED`.
  - A thrown unknown error in production mode → 500 with no stack and no details.
  - The 404 route has a `correlationId`.
- M1: register an unverified account, then Google login with the same email → the old password login fails.
- M4: decrementing counters when they're already 0 stays at 0.
- M5: when the counter update fails (injected failure through the repository), no follow document is left.
- M6: run `acceptAllPending` while one requester unfollows at the same moment → the counts match the real number of follow documents.
- Shutdown: `BackgroundRunner.drain` waits for pending tasks.

**Phase 2 (notifications/FCM):**
- FCM tokens:
  - Login with an fcmToken stores it on the user and the session.
  - The same token used by user B afterwards is gone from A's array and from A's session.
  - 11 logins keep the newest 10.
  - A repeated token moves to the newest position.
- Logout and revocation:
  - Logout removes the current session's token.
  - logout-all, revoke-session, reset-password and change-password remove the revoked tokens.
  - A token the fake provider rejects is removed.
- Login notification:
  - Login pushes NEW_LOGIN to the other tokens only, and stores one NEW_LOGIN document.
  - When the fake provider throws, login still returns 200.
  - With `pushNotifications=false`: the notification is stored, no push.
- Follow notifications:
  - Follow → FOLLOW.
  - A private follow → FOLLOW_REQUEST; cancelling it removes the notification.
  - Accept → FOLLOW_ACCEPTED.
  - Follow/unfollow/follow → one document, one push.
- Comment notifications:
  - A comment by the owner → no notification.
  - A seeded block between the commenter and the owner → no notification.
- Endpoints:
  - The list paginates by cursor, stays stable when new notifications arrive between pages, and includes the sender profile.
  - unread-count, mark one, mark all.
  - Marking or deleting another user's notification → 404.
  - A malformed cursor → 400.

**Phase 3 (replies):**
- Counts:
  - A reply increments `parent.repliesCount` and `post.commentsCount`.
  - A reply to a reply attaches to the top-level comment and sets `replyTo`.
  - Deleting a parent with 3 replies → the post count drops by 4, all the reply images are gone from the fake S3, and the replies return 404.
  - Deleting a reply → both counts −1.
  - Two concurrent replies and deleting a parent at the same moment → no orphan reply, and the counts are consistent.
- Lists:
  - The top-level list excludes replies.
  - The replies list is oldest first and paginated.
- Access:
  - With comments off, a non-owner reply → 403, an owner reply → 201.
  - Replies on a followers-only post by a non-follower → 403.
- Notifications:
  - A reply notifies the parent author (REPLY) and the post owner (COMMENT).
  - When the post owner is also the parent author → one REPLY only.
  - A self-reply → none.

**Phase 4 (friends/blocks):**
- Requests:
  - A send creates the request and a FRIEND_REQUEST notification.
  - A duplicate → 409.
  - A reverse send auto-accepts.
  - Crossed requests sent at the same moment end with exactly one outcome (friends).
- Accept:
  - The sender can't accept their own request.
  - A double accept at the same moment → one 200 and one 404.
  - Both lists contain each other, with no duplicates.
- Cap:
  - 5000 on either side → 409 `FRIEND_LIMIT_REACHED`, the request is kept.
  - Concurrent accepts at 4999 → only one succeeds.
- Other actions:
  - Decline and cancel delete the request and its notification.
  - Unfriend removes it from both sides.
- Lists, status and mutual count:
  - A private user's friends list is 403 for strangers and allowed for friends.
  - All 5 friendship statuses are reachable.
  - The mutual count is correct.
- Block transaction:
  - A block while following both ways, as friends, and with pending follow and friend requests: everything is removed and both users' counts are correct.
  - A block while a follow is created at the same moment ends with no follow.
- Block effects:
  - Blocked users can't see each other's profile (404, or 403 for the blocker), posts (404) or comments, and are excluded from search, suggestions, the feed and comment lists.
  - They can't follow, send friend requests, comment, reply or notify each other.
  - A blocked sender disappears from the notifications list.
- Unblock restores visibility but no relationships.
- The block list is paginated.

**Phase 5 (feed/cache):**
- Feed:
  - The feed includes my posts, followed users' public and followers posts, and friends' posts (including private accounts).
  - It excludes only_me posts of others, pending follows, blocked users and deleted posts.
  - Cursor pages never repeat or skip when new posts arrive between them.
- Cache hit/miss and keys:
  - The second GET has `X-Cache: HIT` and a Redis key exists under the test prefix.
  - A different viewer → MISS (per-viewer key).
  - A followers-only post is never served to a non-follower from another viewer's cache.
- Invalidation and what gets stored:
  - Post update, comment create and profile update → the next GET is a MISS with fresh data.
  - 4xx responses are not stored.
- Redis down:
  - Swap in a cache provider whose `isReady()` returns false → the endpoints work uncached and the rate limit fails open.
  - A cache provider that throws on `get` → the request still returns 200.
- The full suite stays green.

---

## 6. Breaking API changes

None that break an existing client. The behavior changes, all additive or tightening, to list in each phase's report:

- `VALIDATION_ERROR` responses gain `details.issues`. 404 responses gain `correlationId`.
- `GET /api/posts/:postId/comments` returns top-level comments only. There were no replies before, so the results are the same today.
- `commentsCount` now counts comments + replies.
- CommentView gains `parentId`, `repliesCount` and `replyTo`. ProfileView gains `friendship`. Settings gain `pushNotifications`.
- **Followers-only posts and private accounts are also visible to friends.** This widens the audience; see Q2.
- **Blocked users now get 404 or 403** where they used to get content.
- Logout and the other session revocations now also stop pushes to that device.
- Google login on an unverified local account removes the local password (M1).

---

## 7. Disagreements and open questions

### Disagreements (with the proposed option)

1. **Fakes "registered in the DI container" can't exist for the baseline tests, because the container is built after them.**
   - Proposed: the baseline uses `vi.mock` of the pkg provider classes. All tests talk only to `test/helpers/app.ts`, and Phase 1b replaces only that helper with container overrides.
   - The test files themselves stay byte-identical across the refactor, which is the proof the decision wants.
2. **A unique `{senderId, receiverId}` alone allows two crossed pending requests** (A→B and B→A inserted at the same moment are different keys).
   - Proposed: a unique `pairKey` (sorted ids), with `{senderId, receiverId}` kept as a normal index.
   - A duplicate on `pairKey` turns into the "they already asked you" accept path.
3. **Notifications need a deep link for comments.** A comment target alone forces an extra lookup per row and breaks when the comment is deleted.
   - Proposed: one optional `postId` field, set only for COMMENT/REPLY.
4. **`id` vs `_id`.** Every existing view returns `_id` (PostView, CommentView, PublicUser, sessions).
   - Proposed: keep `_id` for notifications too, for consistency, and map it to "notification id" in the docs.
   - If the assignment grader needs a literal `id`, I'd add it to all views in one change, not only to notifications.
5. **Transactions need a replica set.** The `.env.example` default (`mongodb://127.0.0.1:27017`) is a standalone mongod and will fail on every friend, block and reply write.
   - Proposed: document a replica set as required (Atlas already is one; locally: `mongod --replSet rs0` + `rs.initiate()`), and fail fast at startup.
6. **The Block model is needed in Phase 2**, because "never notify between blocked users" applies from the first notification.
   - Proposed: create the Block model, repository and `AccessService.isBlockedEitherWay` in Phase 2 (tests seed blocks directly), and the endpoints and transaction in Phase 4.
7. **Phase 1 is three gates, not one.**
   - 1a: tests on untouched code.
   - 1b: a pure refactor, with the same tests.
   - 1c: bug fixes, each with a new test.
   - Fixing bugs during the refactor would change behavior and void the "same tests pass" proof.
8. **The middleware-like injectables (`AuthGuard`, `RateLimiter`, `ResponseCache`) go in the `utils` group.** That keeps the decided five groups. A sixth `middleware` group would be clearer if you prefer it.
9. **`$addToSet` + trim vs a pipeline for FCM tokens.** I chose the pipeline (reasons in 3.3). CLAUDE.md gets an explicit exception note for capped, ordered sets.
10. **withCache value.**
    - Viewer-scoped keys mean hits come mostly from the same user repeating a request.
    - On Upstash each cached GET adds 1–2 REST round trips.
    - I still recommend it for the ten endpoints listed, which are signing-heavy and do several DB reads. The feed, search and username endpoints are excluded.
11. **IAM least privilege needs `s3:ListBucket`** (prefix-conditioned). With only Get/Put/Delete, HeadObject on a missing key returns 403, and `profile-picture/confirm` turns "upload not found" into a 500.
12. **"Respect the user's notification settings"**: today there is only `emailNotifications`.
    - Proposed: a single `settings.pushNotifications`.
    - Notifications are always stored in-app, and only the push is skipped.
    - Per-type settings would be scope creep.

### Open questions

- **Q1.** Add `GET /api/users/:userId/posts`, a profile feed with page-based pagination and the same visibility and block rules? Scope item 1 says "feeds", but today you can only list your own posts. I recommend yes, in Phase 5, as one small endpoint.
- **Q2.** Should friends count as the audience for followers-only posts and private accounts, as planned? The alternative is for accepting a friend request to also create mutual follows. I recommend audience only, so follower counts stay honest.
- **Q3.** Account deletion doesn't exist (nothing sets `User.isDeleted`). It stays out of scope. M14 is latent until it exists.
- **Q4.** Which Redis do the tests run against on Windows? There's no native Redis server for Windows.
  - Options: the Upstash dev database (works, with the test prefix), Memurai, or Docker.
  - Redis-specific tests are skipped with a visible warning when Redis isn't reachable, and that count is listed in the report.
- **Q5.** `CLAUDE.md` is in `.gitignore`, so the required CLAUDE.md rewrites won't be in git history. Should it be tracked?
- **Q6.** Reply to a reply: should the **top-level** comment author also get a REPLY? (Planned: yes, deduped.)
