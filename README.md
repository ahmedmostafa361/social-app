# Social App API

Express 5 + TypeScript + MongoDB (Mongoose) + Redis.

## Run

```bash
npm install
cp .env.example .env
npm run dev
```

Production: `npm run build && npm start`.

MongoDB must be running. Uploads go to S3 (`S3_*` variables). Push notifications use Firebase and are optional: leave the `FIREBASE_*` variables empty to turn them off. For Redis, set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` to use Upstash, or leave them empty to use a local Redis. If Redis is unavailable, the app keeps working (rate limiting and login lockout are skipped with a warning).

## Auth — `/api/auth`

| Method | Path | Description |
| --- | --- | --- |
| POST | `/register` | Create account and email a 6-digit verification code |
| POST | `/verify-account` | Verify email with `{ email, code }` |
| POST | `/resend-verification` | Send a new verification code |
| POST | `/login` | Returns access + refresh token (also set as httpOnly cookies) |
| POST | `/google` | Google sign-in with `{ idToken }` |
| POST | `/refresh-token` | Rotate tokens (body `refreshToken` or cookie). Reusing an old refresh token revokes the session |
| POST | `/logout` | Revoke current session |
| POST | `/logout-all` | Revoke every session |
| GET | `/sessions` | List active sessions |
| DELETE | `/sessions/:sessionId` | Revoke one session |
| POST | `/forgot-password` | Email a password reset code |
| POST | `/reset-password` | `{ email, code, newPassword, confirmPassword }`, revokes all sessions |

## Users — `/api/users`

| Method | Path | Description |
| --- | --- | --- |
| GET / PATCH | `/me` | Get / update own profile |
| GET / PATCH | `/me/settings` | Privacy (`isPrivate`) and `emailNotifications`. Switching to public auto-accepts pending requests |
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
| GET | `/:userId/followers`, `/:userId/following` | Hidden for private accounts unless you follow them |
| POST / DELETE | `/:userId/follow` | Follow (or request if private) / unfollow (or cancel request) |
| PATCH / DELETE | `/me/profile-picture` | PATCH: upload with multipart field `image` (jpg, png, webp, gif, max 5MB). DELETE: remove |
| POST | `/me/profile-picture/upload-url` | `{ contentType, size }` returns a presigned S3 `uploadUrl`. PUT the file there with the same `Content-Type` |
| POST | `/me/profile-picture/confirm` | `{ key }` after the PUT. The file is checked (exists, real image, size) and set as the picture |
| POST | `/profile-picture/webhook` | Called by the S3 Lambda trigger with header `x-webhook-secret`. Enabled only when `UPLOAD_WEBHOOK_SECRET` is set |
| POST / DELETE | `/me/devices` | `{ token }` register / remove a Firebase (FCM) device token for push notifications |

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

## Comments

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/posts/:postId/comments` | `content`, optional image in multipart field `attachment`. The post owner gets a push notification |
| GET | `/api/posts/:postId/comments?page=&limit=&sort=newest\|oldest` | Comments of a post |
| GET | `/api/comments/:commentId` | One comment |
| PATCH | `/api/comments/:commentId` | Comment owner only. `content`, new `attachment`, or `removeAttachment=true` |
| DELETE | `/api/comments/:commentId` | Comment owner or post owner |

## S3 upload trigger (Lambda)

`lambda/s3-upload-trigger/index.ts` handles S3 `ObjectCreated` events and calls `/api/users/profile-picture/webhook`, so a presigned upload is applied even if the app never calls `/confirm`. Build it with `npx tsc -p lambda/s3-upload-trigger`, rename `dist/index.js` to `index.mjs`, and set `API_URL`, `UPLOAD_WEBHOOK_SECRET` and `S3_KEY_PREFIX` on the function. The API must be reachable from the internet for this.
