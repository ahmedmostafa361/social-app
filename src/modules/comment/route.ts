import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import { uploadFiles } from "../../lib/media/multer.js";
import type { AuthGuard } from "../../lib/middleware/auth.guard.js";
import type { RateLimiter } from "../../lib/middleware/rate-limit.js";
import type { ResponseCache } from "../../lib/cache/response-cache.js";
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
    const responseCache = container.resolve<ResponseCache>(TOKENS.utils.ResponseCache);

    const commentLimit = limiter.limit({ name: "create-comment", windowSeconds: 3600, max: 120 });
    const uploadImage = uploadFiles({ field: "attachment", maxCount: 1, kinds: ["image"] });
    const cacheComments = responseCache.withCache({ name: "post-comments", ttl: 60, scope: commentController.postCacheScope });

    router.post("/", authGuard, commentLimit, uploadImage, validate({ params: postIdParamsSchema, body: createCommentSchema }), commentController.create);
    router.get("/", optionalGuard, validate({ params: postIdParamsSchema, query: listCommentsSchema }), cacheComments, commentController.listByPost);

    return router;
}

export function buildCommentRouter(container: DependencyContainer): Router {
    const router = Router();
    const commentController = container.resolve<CommentController>(TOKENS.controllers.Comment);
    const { required: authGuard, optional: optionalGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);
    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);
    const responseCache = container.resolve<ResponseCache>(TOKENS.utils.ResponseCache);

    const commentLimit = limiter.limit({ name: "create-comment", windowSeconds: 3600, max: 120 });
    const uploadImage = uploadFiles({ field: "attachment", maxCount: 1, kinds: ["image"] });
    const cacheComment = responseCache.withCache({ name: "comment", ttl: 60, scope: commentController.commentCacheScope });
    const cacheReplies = responseCache.withCache({ name: "comment-replies", ttl: 60, scope: commentController.commentCacheScope });

    router.post("/:commentId/replies", authGuard, commentLimit, uploadImage, validate({ params: commentIdParamsSchema, body: createReplySchema }), commentController.reply);
    router.get("/:commentId/replies", optionalGuard, validate({ params: commentIdParamsSchema, query: listRepliesSchema }), cacheReplies, commentController.listReplies);
    router.get("/:commentId", optionalGuard, validate({ params: commentIdParamsSchema }), cacheComment, commentController.getById);
    router.patch("/:commentId", authGuard, uploadImage, validate({ params: commentIdParamsSchema, body: updateCommentSchema }), commentController.update);
    router.delete("/:commentId", authGuard, validate({ params: commentIdParamsSchema }), commentController.delete);

    return router;
}
