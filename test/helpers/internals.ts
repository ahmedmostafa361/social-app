import { Types } from "mongoose";
import type { Request } from "express";
import type { DependencyContainer } from "tsyringe";
import type { GraphQLContextFactory } from "../../src/graphql/context.js";
import { assertTransactionsSupported, connectDB } from "../../src/lib/db/connection.js";
import type { ResponseCache } from "../../src/lib/cache/response-cache.js";
import { TOKENS } from "../../src/lib/di/tokens.js";
import { BackgroundRunner } from "../../src/lib/utils/background.js";
import type { SessionService } from "../../src/modules/auth/service/session.service.js";
import type { BlockRepository } from "../../src/modules/block/repository/block.repository.js";
import type { CommentRepository } from "../../src/modules/comment/repository/comment.repository.js";
import type { FriendRequestRepository } from "../../src/modules/friend/repository/friend-request.repository.js";
import { collectInvalidTokens } from "../../src/pkg/notification/firebase.js";
import type { ConversationRepository } from "../../src/modules/message/repository/conversation.repository.js";
import type { MessageRepository } from "../../src/modules/message/repository/message.repository.js";
import type { NotificationRepository } from "../../src/modules/notification/repository/notification.repository.js";
import type { AccessService } from "../../src/modules/user/service/access.service.js";
import type { NotificationService } from "../../src/modules/notification/service/notification.service.js";
import type { DeviceService } from "../../src/modules/user/service/device.service.js";
import type { PostRepository } from "../../src/modules/post/repository/post.repository.js";
import type { FollowRepository } from "../../src/modules/user/repository/follow.repository.js";
import { buildSearchFilter, type UserRepository } from "../../src/modules/user/repository/user.repository.js";
import { models } from "./db.js";

export { assertTransactionsSupported, BackgroundRunner, collectInvalidTokens, connectDB };
export { buildGraphQLSchema } from "../../src/graphql/graphql.js";
export { GRAPHQL_LIMITS, graphqlValidationRules } from "../../src/graphql/rules.js";

export const graphqlContext = (container: DependencyContainer, viewerToken?: string) =>
    container.resolve<GraphQLContextFactory>(TOKENS.utils.GraphQLContext).create({
        headers: viewerToken ? { authorization: `Bearer ${viewerToken}` } : {},
        cookies: {},
        correlationId: "test-correlation-id",
    } as unknown as Request);

export const services = (container: DependencyContainer) => ({
    notifications: container.resolve<NotificationService>(TOKENS.services.Notification),
    devices: container.resolve<DeviceService>(TOKENS.services.Device),
    sessions: container.resolve<SessionService>(TOKENS.services.Session),
    access: container.resolve<AccessService>(TOKENS.services.Access),
});

export const responseCache = (container: DependencyContainer): ResponseCache =>
    container.resolve<ResponseCache>(TOKENS.utils.ResponseCache);

export const repositories = (container: DependencyContainer) => ({
    users: container.resolve<UserRepository>(TOKENS.repositories.User),
    follows: container.resolve<FollowRepository>(TOKENS.repositories.Follow),
    posts: container.resolve<PostRepository>(TOKENS.repositories.Post),
    comments: container.resolve<CommentRepository>(TOKENS.repositories.Comment),
    notifications: container.resolve<NotificationRepository>(TOKENS.repositories.Notification),
    blocks: container.resolve<BlockRepository>(TOKENS.repositories.Block),
    friendRequests: container.resolve<FriendRequestRepository>(TOKENS.repositories.FriendRequest),
    messages: container.resolve<MessageRepository>(TOKENS.repositories.Message),
    conversations: container.resolve<ConversationRepository>(TOKENS.repositories.Conversation),
});

export async function searchQueryPlan(container: DependencyContainer, query: string, excludeIds: string[] = []): Promise<string> {
    const { users } = repositories(container);
    const plan = await users
        .searchQuery({ regex: `^${query}`, excludeIds, page: 1, limit: 20 })
        .explain("queryPlanner");
    return JSON.stringify(plan);
}

export async function searchPlan(prefix: string): Promise<string> {
    const plan = await models.User.find(buildSearchFilter(`^${prefix}`, [])).explain("queryPlanner");
    return JSON.stringify(plan);
}

export async function feedPlan(container: DependencyContainer, viewerId: string, authorIds: string[]): Promise<string> {
    const { posts } = repositories(container);
    const ids = authorIds.map((id) => new Types.ObjectId(id));
    const plan = await posts.feedQuery(viewerId, ids, undefined, 20).explain("queryPlanner");
    return JSON.stringify(plan);
}

export async function feedPlanWithCursor(container: DependencyContainer, viewerId: string, authorIds: string[]): Promise<string> {
    const { posts } = repositories(container);
    const ids = authorIds.map((id) => new Types.ObjectId(id));
    const cursor = { createdAt: new Date(), id: String(new Types.ObjectId()) };
    const plan = await posts.feedQuery(viewerId, ids, cursor, 20).explain("queryPlanner");
    return JSON.stringify(plan);
}
