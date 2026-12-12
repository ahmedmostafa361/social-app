import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import { listNotificationsSchema, notificationIdArgsSchema } from "../../modules/notification/dto/notification.dto.js";
import type { NotificationService, NotificationView } from "../../modules/notification/service/notification.service.js";
import { requireAuth } from "../auth.js";
import { idOf, type Args, type Resolvers } from "../common.type.js";
import type { GraphQLContext } from "../context.js";
import { parseArgs } from "../validation.js";

export function buildNotificationResolvers(container: DependencyContainer): Resolvers {
    const notificationService = container.resolve<NotificationService>(TOKENS.services.Notification);

    return {
        Notification: {
            id: (notification: NotificationView) => idOf(notification._id),
            isSeen: (notification: NotificationView) => notification.isRead,
            targetType: (notification: NotificationView) => notification.target.type,
            targetId: (notification: NotificationView) => idOf(notification.target.id),
            postId: (notification: NotificationView) => idOf(notification.target.postId),
        },
        Query: {
            notifications: (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                return notificationService.list(viewer.userId, parseArgs(listNotificationsSchema, args));
            },
            unseenNotificationsCount: (_parent: unknown, _args: Args, ctx: GraphQLContext) =>
                notificationService.unreadCount(requireAuth(ctx).userId),
        },
        Mutation: {
            markNotificationSeen: async (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                const { id } = parseArgs(notificationIdArgsSchema, args);
                const result = await notificationService.markRead(viewer.userId, id);
                return { id: result._id, isSeen: result.isRead };
            },
            markAllNotificationsSeen: async (_parent: unknown, _args: Args, ctx: GraphQLContext) => {
                const { updated } = await notificationService.markAllRead(requireAuth(ctx).userId);
                return updated;
            },
            deleteNotification: async (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                const { id } = parseArgs(notificationIdArgsSchema, args);
                await notificationService.delete(viewer.userId, id);
                return true;
            },
        },
    };
}
