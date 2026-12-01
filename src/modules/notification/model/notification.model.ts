import { model, Schema, type Types } from "mongoose";
import { NotificationTargetType, NotificationType, UPSERT_TYPES } from "../enum/enum.js";

export const NOTIFICATION_TTL_SECONDS = 90 * 24 * 60 * 60;

export interface INotification {
    recipientId: Types.ObjectId;
    senderId: Types.ObjectId | null;
    type: NotificationType;
    targetType: NotificationTargetType;
    targetId: Types.ObjectId;
    postId?: Types.ObjectId;
    isRead: boolean;
    createdAt: Date;
}

const notificationSchema = new Schema<INotification>(
    {
        recipientId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        senderId: { type: Schema.Types.ObjectId, ref: "User", default: null },
        type: { type: String, enum: Object.values(NotificationType), required: true },
        targetType: { type: String, enum: Object.values(NotificationTargetType), required: true },
        targetId: { type: Schema.Types.ObjectId, required: true },
        postId: { type: Schema.Types.ObjectId, ref: "Post" },
        isRead: { type: Boolean, default: false },
    },
    { timestamps: { createdAt: true, updatedAt: false } }
);

notificationSchema.index({ recipientId: 1, createdAt: -1, _id: -1 });
notificationSchema.index({ recipientId: 1, isRead: 1 });
notificationSchema.index({ postId: 1, type: 1 }, { sparse: true });
notificationSchema.index({ targetId: 1, type: 1 });
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: NOTIFICATION_TTL_SECONDS, name: "createdAt_ttl_90d" });
notificationSchema.index(
    { recipientId: 1, senderId: 1, type: 1, targetId: 1 },
    {
        unique: true,
        name: "upsert_types_unique",
        partialFilterExpression: { type: { $in: [...UPSERT_TYPES] } },
    }
);

export const Notification = model<INotification>("Notification", notificationSchema);
