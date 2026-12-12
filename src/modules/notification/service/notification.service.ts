import type { Types } from "mongoose";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import type { BackgroundRunner } from "../../../lib/utils/background.js";
import { buildCursorPage } from "../../../lib/utils/cursor.js";
import { logger } from "../../../pkg/logger/logger.js";
import type { PushMessage } from "../../../pkg/notification/notification.interface.js";
import type { PublicUser } from "../../user/interface/user.interface.js";
import type { UserMapper } from "../../user/mapper/user.mapper.js";
import type { UserRepository } from "../../user/repository/user.repository.js";
import type { AccessService } from "../../user/service/access.service.js";
import type { ListNotificationsDto } from "../dto/notification.dto.js";
import { NotificationTargetType, NotificationType, UPSERT_TYPES } from "../enum/enum.js";
import { notificationNotFound } from "../errors.js";
import type { RemoveFilter, NotificationRepository, NotificationRow } from "../repository/notification.repository.js";
import type { PushService } from "./push.service.js";

type Id = Types.ObjectId | string;

export interface NotifyInput {
    type: NotificationType;
    recipientId: Id;
    senderId: Id | null;
    targetType: NotificationTargetType;
    targetId: Id;
    postId?: Id;
    preview?: string;
    excludeTokens?: string[];
}

export interface NotificationView {
    _id: Types.ObjectId;
    type: NotificationType;
    isRead: boolean;
    createdAt: Date;
    sender: PublicUser | null;
    target: { type: NotificationTargetType; id: Types.ObjectId; postId?: Types.ObjectId };
}

const PREVIEW_LENGTH = 80;

const preview = (content: string): string =>
    content.length > PREVIEW_LENGTH ? `${content.slice(0, PREVIEW_LENGTH - 1)}…` : content;

const PRIORITY: Partial<Record<NotificationType, number>> = { [NotificationType.REPLY]: 1 };

const priorityOf = (type: NotificationType): number => PRIORITY[type] ?? 0;

const buildMessage = (type: NotificationType, senderName: string, text?: string): PushMessage => {
    switch (type) {
        case NotificationType.FOLLOW:
            return { title: "New follower", body: `${senderName} started following you` };
        case NotificationType.FOLLOW_REQUEST:
            return { title: "Follow request", body: `${senderName} wants to follow you` };
        case NotificationType.FOLLOW_ACCEPTED:
            return { title: "Follow request accepted", body: `${senderName} accepted your follow request` };
        case NotificationType.FRIEND_REQUEST:
            return { title: "Friend request", body: `${senderName} sent you a friend request` };
        case NotificationType.FRIEND_ACCEPTED:
            return { title: "Friend request accepted", body: `${senderName} accepted your friend request` };
        case NotificationType.COMMENT:
            return {
                title: "New comment",
                body: `${senderName} commented on your post${text ? `: ${preview(text)}` : ""}`,
            };
        case NotificationType.REPLY:
            return {
                title: "New reply",
                body: `${senderName} replied to your comment${text ? `: ${preview(text)}` : ""}`,
            };
        case NotificationType.NEW_LOGIN:
            return { title: "New login", body: "Your account was just signed in on another device" };
    }
};

@injectable()
export class NotificationService {
    constructor(
        @inject(TOKENS.repositories.Notification) private readonly notifications: NotificationRepository,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.services.Access) private readonly access: AccessService,
        @inject(TOKENS.services.Push) private readonly push: PushService,
        @inject(TOKENS.utils.UserMapper) private readonly mapper: UserMapper,
        @inject(TOKENS.utils.Background) private readonly background: BackgroundRunner
    ) {}

    notifyInBackground(input: NotifyInput | NotifyInput[]): void {
        try {
            this.background.run(() => this.notify(input));
        } catch (error) {
            logger.warn("Could not schedule notification", {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    async notify(input: NotifyInput | NotifyInput[]): Promise<void> {
        const inputs = Array.isArray(input) ? input : [input];
        const unique = this.dedup(inputs.filter((item) => String(item.senderId) !== String(item.recipientId)));

        for (const item of unique) {
            try {
                await this.deliver(item);
            } catch (error) {
                logger.warn("Notification failed", {
                    type: item.type,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
    }

    private dedup(inputs: NotifyInput[]): NotifyInput[] {
        const byRecipient = new Map<string, NotifyInput>();
        for (const item of inputs) {
            const key = String(item.recipientId);
            const current = byRecipient.get(key);
            if (!current || priorityOf(item.type) > priorityOf(current.type)) byRecipient.set(key, item);
        }
        return [...byRecipient.values()];
    }

    private async deliver(item: NotifyInput): Promise<void> {
        if (item.senderId !== null && (await this.access.isBlockedEitherWay(item.senderId, item.recipientId))) return;

        const stored = await this.store(item);
        if (!stored) return;

        if (item.senderId !== null && (await this.access.isBlockedEitherWay(item.senderId, item.recipientId))) {
            await this.notifications.deleteOne({ _id: stored.id });
            return;
        }

        await this.sendPush(item, stored);
    }

    private async store(item: NotifyInput): Promise<{ id: Types.ObjectId } | null> {
        const fields = { targetType: item.targetType, postId: item.postId };

        if (UPSERT_TYPES.includes(item.type)) {
            const result = await this.notifications.upsertUnique(
                { recipientId: item.recipientId, senderId: item.senderId, type: item.type, targetId: item.targetId },
                fields
            );
            return result?.inserted ? { id: result.notification._id } : null;
        }

        const created = await this.notifications.create({
            recipientId: item.recipientId as Types.ObjectId,
            senderId: item.senderId as Types.ObjectId | null,
            type: item.type,
            targetType: item.targetType,
            targetId: item.targetId as Types.ObjectId,
            ...(item.postId ? { postId: item.postId as Types.ObjectId } : {}),
        });
        return { id: created._id };
    }

    private async sendPush(item: NotifyInput, stored: { id: Types.ObjectId }): Promise<void> {
        const target = await this.users.findPushTarget(item.recipientId);
        if (!target?.pushNotifications) return;

        const excluded = new Set(item.excludeTokens ?? []);
        const tokens = target.tokens.filter((token) => !excluded.has(token));
        if (tokens.length === 0) return;

        const senderName = item.senderId ? ((await this.users.findUserName(item.senderId)) ?? "Someone") : "";
        const message = buildMessage(item.type, senderName, item.preview);

        await this.push.sendToTokens(String(item.recipientId), tokens, {
            ...message,
            data: {
                notificationId: String(stored.id),
                type: item.type,
                targetType: item.targetType,
                targetId: String(item.targetId),
                ...(item.postId ? { postId: String(item.postId) } : {}),
            },
        });
    }

    async remove(filter: RemoveFilter): Promise<void> {
        try {
            await this.notifications.deleteMatching(filter);
        } catch (error) {
            logger.warn("Could not remove notification", {
                type: filter.type,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    async removeForComments(commentIds: Id[]): Promise<void> {
        try {
            await this.notifications.deleteByTargets([NotificationType.COMMENT, NotificationType.REPLY], commentIds);
        } catch (error) {
            logger.warn("Could not remove comment notifications", {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    async removeForPost(postId: Id): Promise<void> {
        try {
            await this.notifications.deleteByPost([NotificationType.COMMENT, NotificationType.REPLY], postId);
        } catch (error) {
            logger.warn("Could not remove post notifications", {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    async removeBetween(first: Id, second: Id): Promise<void> {
        try {
            await this.notifications.deleteBetween(first, second);
        } catch (error) {
            logger.warn("Could not remove notifications between users", {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    private toView(row: NotificationRow, senders: Map<string, PublicUser>): NotificationView {
        return {
            _id: row._id,
            type: row.type,
            isRead: row.isRead,
            createdAt: row.createdAt,
            sender: row.senderId ? (senders.get(String(row.senderId)) ?? null) : null,
            target: {
                type: row.targetType,
                id: row.targetId,
                ...(row.postId ? { postId: row.postId } : {}),
            },
        };
    }

    async list(
        userId: string,
        { cursor, limit }: ListNotificationsDto
    ): Promise<{ items: NotificationView[]; nextCursor: string | null; hasNextPage: boolean }> {
        const blocked = await this.access.blockedIdsFor(userId);
        const rows = await this.notifications.listForRecipient(userId, { cursor, limit, excludeSenderIds: blocked });
        const page = buildCursorPage(rows, limit);

        const senderIds = [...new Map(page.items.flatMap((row) => (row.senderId ? [[String(row.senderId), row.senderId] as const] : []))).values()];
        const senders = await this.mapper.toPublicUsers(await this.users.findPublicByIds(senderIds));
        const byId = new Map(senders.map((sender) => [String(sender._id), sender]));

        return {
            items: page.items.map((row) => this.toView(row, byId)),
            nextCursor: page.nextCursor,
            hasNextPage: page.hasNextPage,
        };
    }

    async unreadCount(userId: string): Promise<number> {
        return this.notifications.countUnread(userId, await this.access.blockedIdsFor(userId));
    }

    async markRead(userId: string, notificationId: string): Promise<{ _id: string; isRead: true }> {
        if (!(await this.notifications.markRead(notificationId, userId))) throw notificationNotFound();
        return { _id: notificationId, isRead: true };
    }

    async markAllRead(userId: string): Promise<{ updated: number }> {
        return { updated: await this.notifications.markAllRead(userId) };
    }

    async delete(userId: string, notificationId: string): Promise<void> {
        if (!(await this.notifications.deleteOwned(notificationId, userId))) throw notificationNotFound();
    }
}
