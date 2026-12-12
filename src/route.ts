import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { buildAuthRouter } from "./modules/auth/route.js";
import { buildBlockRouter } from "./modules/block/route.js";
import { buildCommentRouter } from "./modules/comment/route.js";
import { buildFriendRouter } from "./modules/friend/route.js";
import { buildNotificationRouter } from "./modules/notification/route.js";
import { buildFeedRouter, buildPostRouter } from "./modules/post/route.js";
import { buildUserRouter } from "./modules/user/route.js";

export function buildApiRouter(container: DependencyContainer): Router {
    const router = Router();

    router.use("/auth", buildAuthRouter(container));
    router.use("/users", buildUserRouter(container));
    router.use("/posts", buildPostRouter(container));
    router.use("/feed", buildFeedRouter(container));
    router.use("/comments", buildCommentRouter(container));
    router.use("/friends", buildFriendRouter(container));
    router.use("/blocks", buildBlockRouter(container));
    router.use("/notifications", buildNotificationRouter(container));

    return router;
}
