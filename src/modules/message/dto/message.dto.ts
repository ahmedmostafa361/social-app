import { z } from "zod";
import { cursorPaginationSchema, MAX_PAGE_LIMIT, objectIdSchema } from "../../../lib/validation/validation.js";
import { MESSAGE_LIMITS } from "../model/message.model.js";

export const sendMessageSchema = z
    .object({
        receiverId: objectIdSchema("user id"),
        content: z
            .string()
            .trim()
            .min(1, "Message can't be empty")
            .max(MESSAGE_LIMITS.contentMaxLength, `Message must be at most ${MESSAGE_LIMITS.contentMaxLength} characters`),
        clientMessageId: z
            .string()
            .regex(
                new RegExp(`^[A-Za-z0-9_-]{1,${MESSAGE_LIMITS.clientIdMaxLength}}$`),
                "Invalid clientMessageId"
            )
            .optional(),
    })
    .strict();

export const typingSchema = z
    .object({
        receiverId: objectIdSchema("user id"),
        isTyping: z.boolean(),
    })
    .strict();

export const withUserSchema = z.object({
    withUserId: objectIdSchema("user id"),
});

export const historySchema = cursorPaginationSchema.extend({
    withUserId: objectIdSchema("user id"),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(MESSAGE_LIMITS.historyDefaultLimit),
});

export const conversationsSchema = cursorPaginationSchema;

export type SendMessageDto = z.output<typeof sendMessageSchema>;
export type TypingDto = z.output<typeof typingSchema>;
export type HistoryDto = z.output<typeof historySchema>;
export type ConversationsDto = z.output<typeof conversationsSchema>;
