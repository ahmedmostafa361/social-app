import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import { uploadFiles } from "../../lib/media/multer.js";
import type { AuthGuard } from "../../lib/middleware/auth.guard.js";
import type { RateLimiter } from "../../lib/middleware/rate-limit.js";
import { buildPostCommentRouter } from "../comment/route.js";
import type { PostController } from "./controller/post.controller.js";
import { POST_LIMITS } from "./model/post.model.js";

export function buildPostRouter(container: DependencyContainer): Router {
    const router = Router();
    const postController = container.resolve<PostController>(TOKENS.controllers.Post);
    const { required: authGuard, optional: optionalGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);
    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);

    const createLimit = limiter.limit({ name: "create-post", windowSeconds: 3600, max: 30 });
    const uploadMedia = uploadFiles({
        field: "attachments",
        maxCount: POST_LIMITS.maxAttachments,
        kinds: ["image", "video"],
    });

    router.post("/", authGuard, createLimit, uploadMedia, postController.create);
    router.get("/", authGuard, postController.listMine);
    router.get("/:postId", optionalGuard, postController.getById);
    router.patch("/:postId", authGuard, uploadMedia, postController.update);
    router.delete("/:postId", authGuard, postController.delete);

    router.use("/:postId/comments", buildPostCommentRouter(container));

    return router;
}
