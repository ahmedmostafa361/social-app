import { model, Schema, type Types } from "mongoose";

export interface ILastMessage {
    _id: Types.ObjectId;
    senderId: Types.ObjectId;
    content: string;
    createdAt: Date;
}

export interface IConversation {
    pairKey: string;
    participants: Types.ObjectId[];
    lastMessage: ILastMessage | null;
    lastMessageAt: Date | null;
    createdAt: Date;
}

const lastMessageSchema = new Schema<ILastMessage>(
    {
        _id: { type: Schema.Types.ObjectId, required: true },
        senderId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        content: { type: String, required: true },
        createdAt: { type: Date, required: true },
    },
    { _id: false }
);

const conversationSchema = new Schema<IConversation>(
    {
        pairKey: { type: String, required: true },
        participants: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], required: true },
        lastMessage: { type: lastMessageSchema, default: null },
        lastMessageAt: { type: Date, default: null },
    },
    { timestamps: { createdAt: true, updatedAt: false } }
);

conversationSchema.index({ pairKey: 1 }, { unique: true });
conversationSchema.index({ participants: 1, lastMessageAt: -1, _id: -1 });

export const Conversation = model<IConversation>("Conversation", conversationSchema);
