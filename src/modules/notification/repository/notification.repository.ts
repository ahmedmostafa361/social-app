import type { HydratedDocument, Types } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { cursorFilter, type Cursor } from "../../../lib/utils/cursor.js";
import type { NotificationTargetType, NotificationType } from "../enum/enum.js";
import { Notification, type INotification } from "../model/notification.model.js";

type Id = Types.ObjectId | string;

export interface NotificationRow extends INotification {
    _id: Types.ObjectId;
}

export interface NotificationKey {
    recipientId: Id;
    senderId: Id | null;
    type: NotificationType;
    targetId: Id;
}

export interface NotificationFields {
    targetType: NotificationTargetType;
    postId?: Id | undefined;
}

export interface RemoveFilter {
    recipientId: Id;
    senderId: Id | Id[] | null;
    type: NotificationType;
    targetId: Id | Id[];
}

const isDuplicateKey = (error: unknown): boolean =>
    typeof error === "object" && error !== null && "code" in error && error.code === 11000;

const matchOne = (value: Id | Id[]): Id | { $in: Id[] } => (Array.isArray(value) ? { $in: value } : value);

const excludeSenders = (senderIds: Id[]): Record<string, unknown> =>
    senderIds.length > 0 ? { senderId: { $nin: senderIds } } : {};

@injectable()
export class NotificationRepository extends AbstractRepository<INotification> {
    constructor() {
        super(Notification);
    }

    async upsertUnique(
        key: NotificationKey,
        fields: NotificationFields
    ): Promise<{ notification: HydratedDocument<INotification>; inserted: boolean } | null> {
        const update = {
            $set: {
                isRead: false,
                createdAt: new Date(),
                targetType: fields.targetType,
                ...(fields.postId ? { postId: fields.postId } : {}),
            },
        };

        try {
            const result = await this.model.findOneAndUpdate(key, update, {
                upsert: true,
                returnDocument: "after",
                includeResultMetadata: true,
                timestamps: false,
                overwriteImmutable: true,
            });
            if (!result.value) return null;
            return { notification: result.value, inserted: result.lastErrorObject?.updatedExisting !== true };
        } catch (error) {
            if (!isDuplicateKey(error)) throw error;
            const existing = await this.model.findOne(key);
            return existing ? { notification: existing, inserted: false } : null;
        }
    }

    async listForRecipient(
        recipientId: Id,
        options: { cursor?: Cursor | undefined; limit: number; excludeSenderIds: Id[] }
    ): Promise<NotificationRow[]> {
        return this.model
            .find({
                recipientId,
                ...excludeSenders(options.excludeSenderIds),
                ...cursorFilter(options.cursor),
            })
            .sort({ createdAt: -1, _id: -1 })
            .limit(options.limit + 1)
            .lean<NotificationRow[]>();
    }

    async countUnread(recipientId: Id, excludeSenderIds: Id[]): Promise<number> {
        return this.model.countDocuments({ recipientId, isRead: false, ...excludeSenders(excludeSenderIds) });
    }

    async markRead(id: Id, recipientId: Id): Promise<boolean> {
        const result = await this.model.updateOne({ _id: id, recipientId }, { $set: { isRead: true } });
        return result.matchedCount > 0;
    }

    async markAllRead(recipientId: Id): Promise<number> {
        const result = await this.model.updateMany({ recipientId, isRead: false }, { $set: { isRead: true } });
        return result.modifiedCount;
    }

    async deleteOwned(id: Id, recipientId: Id): Promise<boolean> {
        const result = await this.model.deleteOne({ _id: id, recipientId });
        return result.deletedCount > 0;
    }

    async deleteMatching(filter: RemoveFilter): Promise<number> {
        const result = await this.model.deleteMany({
            recipientId: filter.recipientId,
            senderId: filter.senderId === null ? null : matchOne(filter.senderId),
            type: filter.type,
            targetId: matchOne(filter.targetId),
        });
        return result.deletedCount;
    }

    async deleteByTargets(types: NotificationType[], targetIds: Id[]): Promise<number> {
        if (targetIds.length === 0) return 0;
        const result = await this.model.deleteMany({ type: { $in: types }, targetId: { $in: targetIds } });
        return result.deletedCount;
    }

    async deleteBetween(first: Id, second: Id): Promise<number> {
        const result = await this.model.deleteMany({
            $or: [
                { recipientId: first, senderId: second },
                { recipientId: second, senderId: first },
            ],
        });
        return result.deletedCount;
    }

    async deleteByPost(types: NotificationType[], postId: Id): Promise<number> {
        const result = await this.model.deleteMany({ type: { $in: types }, postId });
        return result.deletedCount;
    }
}
