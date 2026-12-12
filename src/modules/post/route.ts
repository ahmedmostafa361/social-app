import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import { uploadFiles } from "../../lib/media/multer.js";
import type { AuthGuard } from "../../lib/middleware/auth.guard.js";
import type { RateLimiter } from "../../lib/middleware/rate-limit.js";
import { validate } from "../../lib/validation/validate.middleware.js";
import { buildPostCommentRouter } from "../comment/route.js";
import { createPostSchema, cursorPaginationSchema, paginationSchema, postIdParamsSchema, updatePostSchema } from "./dto/post.dto.js";
import type { PostController } from "./controller/post.controller.js";
import { POST_LIMITS } from "./model/post.model.js";

export function buildFeedRouter(container: DependencyContainer): Router {
    const router = Router();
    const postController = container.resolve<PostController>(TOKENS.controllers.Post);
    const { required: authGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);

    router.get("/", authGuard, validate({ query: cursorPaginationSchema }), postController.feed);

    return router;
}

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

    router.post("/", authGuard, createLimit, uploadMedia, validate({ body: createPostSchema }), postController.create);
    router.get("/", authGuard, validate({ query: paginationSchema }), postController.listMine);
    router.get("/:postId", optionalGuard, validate({ params: postIdParamsSchema }), postController.getById);
    router.patch("/:postId", authGuard, uploadMedia, validate({ params: postIdParamsSchema, body: updatePostSchema }), postController.update);
    router.delete("/:postId", authGuard, validate({ params: postIdParamsSchema }), postController.delete);

    router.use("/:postId/comments", buildPostCommentRouter(container));

    return router;
}
