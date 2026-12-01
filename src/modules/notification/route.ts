import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import type { AuthGuard } from "../../lib/middleware/auth.guard.js";
import { validate } from "../../lib/validation/validate.middleware.js";
import type { NotificationController } from "./controller/notification.controller.js";
import { listNotificationsSchema, notificationParamsSchema } from "./dto/notification.dto.js";

export function buildNotificationRouter(container: DependencyContainer): Router {
    const router = Router();
    const controller = container.resolve<NotificationController>(TOKENS.controllers.Notification);
    const { required: authGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);

    router.get("/", authGuard, validate({ query: listNotificationsSchema }), controller.list);
    router.get("/unread-count", authGuard, controller.unreadCount);
    router.patch("/read-all", authGuard, controller.markAllRead);
    router.patch("/:notificationId/read", authGuard, validate({ params: notificationParamsSchema }), controller.markRead);
    router.delete("/:notificationId", authGuard, validate({ params: notificationParamsSchema }), controller.remove);

    return router;
}
