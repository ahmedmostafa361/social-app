import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import { uploadFiles } from "../../lib/media/multer.js";
import type { AuthGuard } from "../../lib/middleware/auth.guard.js";
import type { RateLimiter } from "../../lib/middleware/rate-limit.js";
import type { CommentController } from "./controller/comment.controller.js";

export function buildPostCommentRouter(container: DependencyContainer): Router {
    const router = Router({ mergeParams: true });
    const commentController = container.resolve<CommentController>(TOKENS.controllers.Comment);
    const { required: authGuard, optional: optionalGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);
    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);

    const commentLimit = limiter.limit({ name: "create-comment", windowSeconds: 3600, max: 120 });
    const uploadImage = uploadFiles({ field: "attachment", maxCount: 1, kinds: ["image"] });

    router.post("/", authGuard, commentLimit, uploadImage, commentController.create);
    router.get("/", optionalGuard, commentController.listByPost);

    return router;
}

export function buildCommentRouter(container: DependencyContainer): Router {
    const router = Router();
    const commentController = container.resolve<CommentController>(TOKENS.controllers.Comment);
    const { required: authGuard, optional: optionalGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);

    const uploadImage = uploadFiles({ field: "attachment", maxCount: 1, kinds: ["image"] });

    router.get("/:commentId", optionalGuard, commentController.getById);
    router.patch("/:commentId", authGuard, uploadImage, commentController.update);
    router.delete("/:commentId", authGuard, commentController.delete);

    return router;
}
