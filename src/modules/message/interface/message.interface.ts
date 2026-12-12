import type { Types } from "mongoose";
import type { ILastMessage } from "../model/conversation.model.js";

export interface MessageView {
    _id: Types.ObjectId;
    senderId: Types.ObjectId;
    receiverId: Types.ObjectId;
    content: string;
    clientMessageId: string | null;
    readAt: Date | null;
    createdAt: Date;
}

export interface ConversationRow {
    _id: Types.ObjectId;
    pairKey: string;
    participants: Types.ObjectId[];
    lastMessage: ILastMessage;
    lastMessageAt: Date;
}

export interface ConversationView {
    _id: Types.ObjectId;
    partnerId: Types.ObjectId;
    lastMessage: ILastMessage;
    unreadCount: number;
    lastMessageAt: Date;
}

export interface SendResult {
    message: MessageView;
    duplicate: boolean;
}
