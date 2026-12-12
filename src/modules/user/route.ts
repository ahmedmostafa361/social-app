import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import { uploadFiles } from "../../lib/media/multer.js";
import type { AuthGuard } from "../../lib/middleware/auth.guard.js";
import type { RateLimiter } from "../../lib/middleware/rate-limit.js";
import type { ResponseCache } from "../../lib/cache/response-cache.js";
import { uploadWebhookGuard } from "../../lib/middleware/webhook.guard.js";
import { validate } from "../../lib/validation/validate.middleware.js";
import type { FriendController } from "../friend/controller/friend.controller.js";
import type { PostController } from "../post/controller/post.controller.js";
import type { UserController } from "./controller/user.controller.js";
import {
    changePasswordSchema,
    deviceTokenSchema,
    paginationSchema,
    profilePictureUploadUrlSchema,
    searchUsersSchema,
    suggestionsSchema,
    updateProfileSchema,
    updateSettingsSchema,
    uploadKeySchema,
    userIdParamsSchema,
    userNameParamsSchema,
} from "./dto/user.dto.js";

export function buildUserRouter(container: DependencyContainer): Router {
    const router = Router();
    const userController = container.resolve<UserController>(TOKENS.controllers.User);
    const friendController = container.resolve<FriendController>(TOKENS.controllers.Friend);
    const postController = container.resolve<PostController>(TOKENS.controllers.Post);
    const { required: authGuard, optional: optionalGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);
    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);
    const responseCache = container.resolve<ResponseCache>(TOKENS.utils.ResponseCache);

    const searchLimit = limiter.limit({ name: "user-search", windowSeconds: 60, max: 30 });
    const followLimit = limiter.limit({ name: "follow", windowSeconds: 3600, max: 200 });
    const avatarLimit = limiter.limit({ name: "profile-picture", windowSeconds: 3600, max: 20 });
    const uploadAvatar = uploadFiles({ field: "image", maxCount: 1, kinds: ["image"] });

    const userScope = userController.userCacheScope;
    const cacheProfile = responseCache.withCache({ name: "user-profile", ttl: 120, scope: userScope });
    const cacheFollowers = responseCache.withCache({ name: "user-followers", ttl: 60, scope: userScope });
    const cacheFollowing = responseCache.withCache({ name: "user-following", ttl: 60, scope: userScope });
    const cacheFriends = responseCache.withCache({ name: "user-friends", ttl: 60, scope: userScope });
    const cacheMutualFriends = responseCache.withCache({ name: "user-mutual-friends", ttl: 120, scope: userScope });
    const cacheSuggestions = responseCache.withCache({ name: "user-suggestions", ttl: 300, scope: userController.viewerCacheScope });

    router.get("/me", authGuard, userController.getMe);
    router.patch("/me", authGuard, validate({ body: updateProfileSchema }), userController.updateMe);
    router.get("/me/settings", authGuard, userController.getSettings);
    router.patch("/me/settings", authGuard, validate({ body: updateSettingsSchema }), userController.updateSettings);
    router.patch("/me/password", authGuard, validate({ body: changePasswordSchema }), userController.changePassword);

    router.patch("/me/profile-picture", authGuard, avatarLimit, uploadAvatar, userController.uploadProfilePicture);
    router.post("/me/profile-picture/upload-url", authGuard, avatarLimit, validate({ body: profilePictureUploadUrlSchema }), userController.profilePictureUploadUrl);
    router.post("/me/profile-picture/confirm", authGuard, validate({ body: uploadKeySchema }), userController.confirmProfilePicture);
    router.delete("/me/profile-picture", authGuard, userController.removeProfilePicture);
    router.post("/profile-picture/webhook", uploadWebhookGuard, validate({ body: uploadKeySchema }), userController.profilePictureWebhook);

    router.post("/me/devices", authGuard, validate({ body: deviceTokenSchema }), userController.registerDevice);
    router.delete("/me/devices", authGuard, validate({ body: deviceTokenSchema }), userController.removeDevice);

    router.get("/me/followers", authGuard, validate({ query: paginationSchema }), userController.myFollowers);
    router.get("/me/following", authGuard, validate({ query: paginationSchema }), userController.myFollowing);
    router.delete("/me/followers/:userId", authGuard, validate({ params: userIdParamsSchema }), userController.removeFollower);

    router.get("/me/follow-requests", authGuard, validate({ query: paginationSchema }), userController.incomingRequests);
    router.get("/me/follow-requests/sent", authGuard, validate({ query: paginationSchema }), userController.outgoingRequests);
    router.post("/me/follow-requests/:userId/accept", authGuard, validate({ params: userIdParamsSchema }), userController.acceptRequest);
    router.delete("/me/follow-requests/:userId", authGuard, validate({ params: userIdParamsSchema }), userController.declineRequest);

    router.get("/search", optionalGuard, searchLimit, validate({ query: searchUsersSchema }), userController.search);
    router.get("/suggestions", authGuard, validate({ query: suggestionsSchema }), cacheSuggestions, userController.suggestions);
    router.get("/username/:userName", optionalGuard, validate({ params: userNameParamsSchema }), userController.getProfileByUserName);

    router.get("/:userId", optionalGuard, validate({ params: userIdParamsSchema }), cacheProfile, userController.getProfileById);
    router.get("/:userId/followers", optionalGuard, validate({ params: userIdParamsSchema, query: paginationSchema }), cacheFollowers, userController.followers);
    router.get("/:userId/following", optionalGuard, validate({ params: userIdParamsSchema, query: paginationSchema }), cacheFollowing, userController.following);
    router.get("/:userId/posts", optionalGuard, validate({ params: userIdParamsSchema, query: paginationSchema }), postController.listOfUser);
    router.get("/:userId/friends", optionalGuard, validate({ params: userIdParamsSchema, query: paginationSchema }), cacheFriends, friendController.listOf);
    router.get("/:userId/friendship", authGuard, validate({ params: userIdParamsSchema }), friendController.friendship);
    router.get("/:userId/mutual-friends", authGuard, validate({ params: userIdParamsSchema }), cacheMutualFriends, friendController.mutualFriends);
    router.post("/:userId/follow", authGuard, followLimit, validate({ params: userIdParamsSchema }), userController.follow);
    router.delete("/:userId/follow", authGuard, validate({ params: userIdParamsSchema }), userController.unfollow);

    return router;
}
