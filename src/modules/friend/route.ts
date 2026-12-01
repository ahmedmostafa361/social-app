import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import type { AuthGuard } from "../../lib/middleware/auth.guard.js";
import type { RateLimiter } from "../../lib/middleware/rate-limit.js";
import { validate } from "../../lib/validation/validate.middleware.js";
import type { FriendController } from "./controller/friend.controller.js";
import { paginationSchema, userIdParamsSchema } from "./dto/friend.dto.js";

export function buildFriendRouter(container: DependencyContainer): Router {
    const router = Router();
    const controller = container.resolve<FriendController>(TOKENS.controllers.Friend);
    const { required: authGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);
    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);

    const friendLimit = limiter.limit({ name: "friend", windowSeconds: 3600, max: 100 });
    const params = validate({ params: userIdParamsSchema });
    const pages = validate({ query: paginationSchema });

    router.get("/requests/incoming", authGuard, pages, controller.incoming);
    router.get("/requests/outgoing", authGuard, pages, controller.outgoing);
    router.post("/requests/:userId/accept", authGuard, friendLimit, params, controller.acceptRequest);
    router.post("/requests/:userId/decline", authGuard, friendLimit, params, controller.declineRequest);
    router.post("/requests/:userId", authGuard, friendLimit, params, controller.sendRequest);
    router.delete("/requests/:userId", authGuard, friendLimit, params, controller.cancelRequest);

    router.get("/", authGuard, pages, controller.listMine);
    router.delete("/:userId", authGuard, friendLimit, params, controller.unfriend);

    return router;
}
