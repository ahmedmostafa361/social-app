import { model, Schema, type Types } from "mongoose";

export const MESSAGE_LIMITS = Object.freeze({
    contentMaxLength: 2000,
    clientIdMaxLength: 64,
    previewLength: 200,
    historyDefaultLimit: 30,
});

export interface IMessage {
    senderId: Types.ObjectId;
    receiverId: Types.ObjectId;
    pairKey: string;
    content: string;
    clientMessageId?: string;
    readAt: Date | null;
    createdAt: Date;
}

const messageSchema = new Schema<IMessage>(
    {
        senderId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        receiverId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        pairKey: { type: String, required: true },
        content: { type: String, required: true, trim: true, minlength: 1, maxlength: MESSAGE_LIMITS.contentMaxLength },
        clientMessageId: { type: String, maxlength: MESSAGE_LIMITS.clientIdMaxLength },
        readAt: { type: Date, default: null },
    },
    { timestamps: { createdAt: true, updatedAt: false } }
);

messageSchema.index({ pairKey: 1, createdAt: -1, _id: -1 });
messageSchema.index(
    { senderId: 1, clientMessageId: 1 },
    { unique: true, partialFilterExpression: { clientMessageId: { $type: "string" } } }
);
messageSchema.index({ receiverId: 1, readAt: 1, pairKey: 1 });

export const Message = model<IMessage>("Message", messageSchema);
