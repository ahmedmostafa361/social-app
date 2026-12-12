import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import { FriendshipStatus } from "../../modules/friend/enum/enum.js";
import type { PostService } from "../../modules/post/service/post.service.js";
import { paginationSchema, userIdArgsSchema, userNameParamsSchema } from "../../modules/user/dto/user.dto.js";
import { RelationshipStatus } from "../../modules/user/enum/enum.js";
import type { IUserSettings, PublicUser } from "../../modules/user/interface/user.interface.js";
import type { ProfileView, UserService } from "../../modules/user/service/user.service.js";
import { requireAuth } from "../auth.js";
import { idOf, pageOf, type Args, type Resolvers } from "../common.type.js";
import type { GraphQLContext } from "../context.js";
import { parseArgs } from "../validation.js";

export function buildUserResolvers(container: DependencyContainer): Resolvers {
    const userService = container.resolve<UserService>(TOKENS.services.User);
    const postService = container.resolve<PostService>(TOKENS.services.Post);

    return {
        RelationshipStatus: {
            NONE: RelationshipStatus.NONE,
            SELF: RelationshipStatus.SELF,
            FOLLOWING: RelationshipStatus.FOLLOWING,
            REQUESTED: RelationshipStatus.REQUESTED,
        },
        FriendshipStatus: {
            NONE: FriendshipStatus.NONE,
            REQUEST_SENT: FriendshipStatus.REQUEST_SENT,
            REQUEST_RECEIVED: FriendshipStatus.REQUEST_RECEIVED,
            FRIENDS: FriendshipStatus.FRIENDS,
            BLOCKED: FriendshipStatus.BLOCKED,
        },
        PublicUser: {
            id: (user: PublicUser) => idOf(user._id),
        },
        Profile: {
            id: (profile: ProfileView) => idOf(profile._id),
            posts: async (profile: ProfileView, args: Args, ctx: GraphQLContext) => {
                const { page, limit } = parseArgs(paginationSchema, args);
                const { posts, pagination } = await postService.listOfUser(ctx.viewer?.userId, String(profile._id), page, limit);
                return pageOf(posts, pagination);
            },
        },
        Me: {
            id: (me: { _id: unknown }) => idOf(me._id),
            settings: ({ settings }: { settings?: Partial<IUserSettings> }) => ({
                isPrivate: settings?.isPrivate === true,
                emailNotifications: settings?.emailNotifications !== false,
                pushNotifications: settings?.pushNotifications !== false,
            }),
        },
        Query: {
            me: (_parent: unknown, _args: Args, ctx: GraphQLContext) => userService.getMe(requireAuth(ctx).userId),
            user: (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const { id } = parseArgs(userIdArgsSchema, args);
                return userService.getProfileById(ctx.viewer?.userId, id);
            },
            userByUserName: (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const { userName } = parseArgs(userNameParamsSchema, args);
                return userService.getProfileByUserName(ctx.viewer?.userId, userName);
            },
        },
    };
}
