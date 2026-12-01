import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import { uploadFiles } from "../../lib/media/multer.js";
import type { AuthGuard } from "../../lib/middleware/auth.guard.js";
import type { RateLimiter } from "../../lib/middleware/rate-limit.js";
import { uploadWebhookGuard } from "../../lib/middleware/webhook.guard.js";
import type { UserController } from "./controller/user.controller.js";

export function buildUserRouter(container: DependencyContainer): Router {
    const router = Router();
    const userController = container.resolve<UserController>(TOKENS.controllers.User);
    const { required: authGuard, optional: optionalGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);
    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);

    const searchLimit = limiter.limit({ name: "user-search", windowSeconds: 60, max: 30 });
    const followLimit = limiter.limit({ name: "follow", windowSeconds: 3600, max: 200 });
    const avatarLimit = limiter.limit({ name: "profile-picture", windowSeconds: 3600, max: 20 });
    const uploadAvatar = uploadFiles({ field: "image", maxCount: 1, kinds: ["image"] });

    router.get("/me", authGuard, userController.getMe);
    router.patch("/me", authGuard, userController.updateMe);
    router.get("/me/settings", authGuard, userController.getSettings);
    router.patch("/me/settings", authGuard, userController.updateSettings);
    router.patch("/me/password", authGuard, userController.changePassword);

    router.patch("/me/profile-picture", authGuard, avatarLimit, uploadAvatar, userController.uploadProfilePicture);
    router.post("/me/profile-picture/upload-url", authGuard, avatarLimit, userController.profilePictureUploadUrl);
    router.post("/me/profile-picture/confirm", authGuard, userController.confirmProfilePicture);
    router.delete("/me/profile-picture", authGuard, userController.removeProfilePicture);
    router.post("/profile-picture/webhook", uploadWebhookGuard, userController.profilePictureWebhook);

    router.post("/me/devices", authGuard, userController.registerDevice);
    router.delete("/me/devices", authGuard, userController.removeDevice);

    router.get("/me/followers", authGuard, userController.myFollowers);
    router.get("/me/following", authGuard, userController.myFollowing);
    router.delete("/me/followers/:userId", authGuard, userController.removeFollower);

    router.get("/me/follow-requests", authGuard, userController.incomingRequests);
    router.get("/me/follow-requests/sent", authGuard, userController.outgoingRequests);
    router.post("/me/follow-requests/:userId/accept", authGuard, userController.acceptRequest);
    router.delete("/me/follow-requests/:userId", authGuard, userController.declineRequest);

    router.get("/search", optionalGuard, searchLimit, userController.search);
    router.get("/suggestions", authGuard, userController.suggestions);
    router.get("/username/:userName", optionalGuard, userController.getProfileByUserName);

    router.get("/:userId", optionalGuard, userController.getProfileById);
    router.get("/:userId/followers", optionalGuard, userController.followers);
    router.get("/:userId/following", optionalGuard, userController.following);
    router.post("/:userId/follow", authGuard, followLimit, userController.follow);
    router.delete("/:userId/follow", authGuard, userController.unfollow);

    return router;
}
