import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import { conversationsSchema, historySchema, withUserSchema } from "../../modules/message/dto/message.dto.js";
import type { ConversationView, MessageView } from "../../modules/message/interface/message.interface.js";
import type { ILastMessage } from "../../modules/message/model/conversation.model.js";
import type { MessageService } from "../../modules/message/service/message.service.js";
import { requireAuth } from "../auth.js";
import { idOf, type Args, type Resolvers } from "../common.type.js";
import type { GraphQLContext } from "../context.js";
import { parseArgs } from "../validation.js";

const isMine = (senderId: unknown, ctx: GraphQLContext): boolean =>
    ctx.viewer !== null && String(senderId) === ctx.viewer.userId;

export function buildMessageResolvers(container: DependencyContainer): Resolvers {
    const messageService = container.resolve<MessageService>(TOKENS.services.Message);

    return {
        Message: {
            id: (message: MessageView) => idOf(message._id),
            isMine: (message: MessageView, _args: Args, ctx: GraphQLContext) => isMine(message.senderId, ctx),
            sender: (message: MessageView, _args: Args, ctx: GraphQLContext) =>
                ctx.loaders.publicUser.load(String(message.senderId)),
            receiver: (message: MessageView, _args: Args, ctx: GraphQLContext) =>
                ctx.loaders.publicUser.load(String(message.receiverId)),
        },
        LastMessage: {
            id: (last: ILastMessage) => idOf(last._id),
            isMine: (last: ILastMessage, _args: Args, ctx: GraphQLContext) => isMine(last.senderId, ctx),
        },
        Conversation: {
            id: (conversation: ConversationView) => idOf(conversation.partnerId),
            partner: (conversation: ConversationView, _args: Args, ctx: GraphQLContext) =>
                ctx.loaders.publicUser.load(String(conversation.partnerId)),
            updatedAt: (conversation: ConversationView) => conversation.lastMessageAt,
        },
        Query: {
            messages: (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                return messageService.history(viewer.userId, parseArgs(historySchema, args));
            },
            conversations: (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                return messageService.conversations(viewer.userId, parseArgs(conversationsSchema, args));
            },
        },
        Mutation: {
            markConversationRead: (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                const { withUserId } = parseArgs(withUserSchema, args);
                return messageService.markRead(viewer.userId, withUserId);
            },
        },
    };
}
