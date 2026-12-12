import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import type { AuthGuard } from "../../lib/middleware/auth.guard.js";
import type { RateLimiter } from "../../lib/middleware/rate-limit.js";
import { validate } from "../../lib/validation/validate.middleware.js";
import type { BlockController } from "./controller/block.controller.js";
import { paginationSchema, userIdParamsSchema } from "./dto/block.dto.js";

export function buildBlockRouter(container: DependencyContainer): Router {
    const router = Router();
    const controller = container.resolve<BlockController>(TOKENS.controllers.Block);
    const { required: authGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);
    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);

    const blockLimit = limiter.limit({ name: "block", windowSeconds: 3600, max: 60 });
    const params = validate({ params: userIdParamsSchema });

    router.get("/", authGuard, validate({ query: paginationSchema }), controller.list);
    router.post("/:userId", authGuard, blockLimit, params, controller.block);
    router.delete("/:userId", authGuard, blockLimit, params, controller.unblock);

    return router;
}
