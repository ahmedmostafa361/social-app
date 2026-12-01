import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import { uploadFiles } from "../../lib/media/multer.js";
import type { AuthGuard } from "../../lib/middleware/auth.guard.js";
import type { RateLimiter } from "../../lib/middleware/rate-limit.js";
import { validate } from "../../lib/validation/validate.middleware.js";
import type { CommentController } from "./controller/comment.controller.js";
import {
    commentIdParamsSchema,
    createCommentSchema,
    createReplySchema,
    listCommentsSchema,
    listRepliesSchema,
    postIdParamsSchema,
    updateCommentSchema,
} from "./dto/comment.dto.js";

export function buildPostCommentRouter(container: DependencyContainer): Router {
    const router = Router({ mergeParams: true });
    const commentController = container.resolve<CommentController>(TOKENS.controllers.Comment);
    const { required: authGuard, optional: optionalGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);
    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);

    const commentLimit = limiter.limit({ name: "create-comment", windowSeconds: 3600, max: 120 });
    const uploadImage = uploadFiles({ field: "attachment", maxCount: 1, kinds: ["image"] });

    router.post("/", authGuard, commentLimit, uploadImage, validate({ params: postIdParamsSchema, body: createCommentSchema }), commentController.create);
    router.get("/", optionalGuard, validate({ params: postIdParamsSchema, query: listCommentsSchema }), commentController.listByPost);

    return router;
}

export function buildCommentRouter(container: DependencyContainer): Router {
    const router = Router();
    const commentController = container.resolve<CommentController>(TOKENS.controllers.Comment);
    const { required: authGuard, optional: optionalGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);

    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);

    const commentLimit = limiter.limit({ name: "create-comment", windowSeconds: 3600, max: 120 });
    const uploadImage = uploadFiles({ field: "attachment", maxCount: 1, kinds: ["image"] });

    router.post("/:commentId/replies", authGuard, commentLimit, uploadImage, validate({ params: commentIdParamsSchema, body: createReplySchema }), commentController.reply);
    router.get("/:commentId/replies", optionalGuard, validate({ params: commentIdParamsSchema, query: listRepliesSchema }), commentController.listReplies);
    router.get("/:commentId", optionalGuard, validate({ params: commentIdParamsSchema }), commentController.getById);
    router.patch("/:commentId", authGuard, uploadImage, validate({ params: commentIdParamsSchema, body: updateCommentSchema }), commentController.update);
    router.delete("/:commentId", authGuard, validate({ params: commentIdParamsSchema }), commentController.delete);

    return router;
}
