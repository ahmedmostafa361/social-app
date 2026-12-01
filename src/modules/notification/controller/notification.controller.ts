import type { Request, Response } from "express";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import { currentUser } from "../../../lib/middleware/auth.guard.js";
import { input } from "../../../lib/validation/validate.middleware.js";
import { listNotificationsSchema, notificationParamsSchema } from "../dto/notification.dto.js";
import type { NotificationService } from "../service/notification.service.js";

@injectable()
export class NotificationController {
    constructor(@inject(TOKENS.services.Notification) private readonly notifications: NotificationService) {}

    list = async (req: Request, res: Response): Promise<void> => {
        const query = input(req, "query", listNotificationsSchema);
        const { items, nextCursor, hasNextPage } = await this.notifications.list(currentUser(req).userId, query);
        res.status(200).json({
            message: "Notifications",
            success: true,
            data: items,
            pagination: { nextCursor, hasNextPage },
        });
    };

    unreadCount = async (req: Request, res: Response): Promise<void> => {
        const count = await this.notifications.unreadCount(currentUser(req).userId);
        res.status(200).json({ message: "Unread notifications", success: true, data: { count } });
    };

    markAllRead = async (req: Request, res: Response): Promise<void> => {
        const data = await this.notifications.markAllRead(currentUser(req).userId);
        res.status(200).json({ message: "All notifications marked as read", success: true, data });
    };

    markRead = async (req: Request, res: Response): Promise<void> => {
        const { notificationId } = input(req, "params", notificationParamsSchema);
        const data = await this.notifications.markRead(currentUser(req).userId, notificationId);
        res.status(200).json({ message: "Notification marked as read", success: true, data });
    };

    remove = async (req: Request, res: Response): Promise<void> => {
        const { notificationId } = input(req, "params", notificationParamsSchema);
        await this.notifications.delete(currentUser(req).userId, notificationId);
        res.status(200).json({ message: "Notification deleted", success: true });
    };
}
