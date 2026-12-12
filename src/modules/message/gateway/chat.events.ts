import type { AuthUser } from "../../../lib/middleware/auth.guard.js";
import type { MessageView } from "../interface/message.interface.js";

export interface AckError {
    code: string;
    message: string;
    details?: Record<string, unknown>;
}

export type AckFailure = { ok: false; error: AckError };

export interface MessagePayload {
    _id: string;
    senderId: string;
    receiverId: string;
    content: string;
    clientMessageId: string | null;
    readAt: string | null;
    createdAt: string;
}

export type SendMessageAck = { ok: true; message: MessagePayload; duplicate: boolean } | AckFailure;

export type TypingAck = { ok: true } | AckFailure;

export interface ClientToServerEvents {
    send_message: (payload: unknown, ack?: (response: SendMessageAck) => void) => void;
    typing: (payload: unknown, ack?: (response: TypingAck) => void) => void;
}

export interface ServerToClientEvents {
    new_message: (payload: { message: MessagePayload }) => void;
    user_typing: (payload: { userId: string; isTyping: boolean }) => void;
    user_online: (payload: { userId: string }) => void;
    user_offline: (payload: { userId: string; lastSeenAt: string }) => void;
    online_friends: (payload: { userIds: string[] }) => void;
}

export type InterServerEvents = Record<string, never>;

export interface SocketData {
    user: AuthUser;
    expiresAt: number;
}

export const userRoom = (userId: string): string => `user:${userId}`;

export const toMessagePayload = (message: MessageView): MessagePayload => ({
    _id: String(message._id),
    senderId: String(message.senderId),
    receiverId: String(message.receiverId),
    content: message.content,
    clientMessageId: message.clientMessageId,
    readAt: message.readAt ? message.readAt.toISOString() : null,
    createdAt: message.createdAt.toISOString(),
});
