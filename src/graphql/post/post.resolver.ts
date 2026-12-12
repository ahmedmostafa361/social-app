import type { DependencyContainer } from "tsyringe";
import { RATE_LIMITS } from "../../lib/config/constants.js";
import { TOKENS } from "../../lib/di/tokens.js";
import type { RateLimiter } from "../../lib/middleware/rate-limit.js";
import type { AttachmentView } from "../../lib/media/media.js";
import {
    createPostSchema,
    cursorPaginationSchema,
    paginationSchema,
    postIdArgsSchema,
    updatePostSchema,
} from "../../modules/post/dto/post.dto.js";
import { PostVisibility } from "../../modules/post/enum/enum.js";
import type { FeedService } from "../../modules/post/service/feed.service.js";
import type { PostService, PostView } from "../../modules/post/service/post.service.js";
import { userPostsArgsSchema } from "../../modules/user/dto/user.dto.js";
import { requireAuth } from "../auth.js";
import { idOf, pageOf, type Args, type Resolvers } from "../common.type.js";
import type { GraphQLContext } from "../context.js";
import { parseArgs } from "../validation.js";

export function buildPostResolvers(container: DependencyContainer): Resolvers {
    const postService = container.resolve<PostService>(TOKENS.services.Post);
    const feedService = container.resolve<FeedService>(TOKENS.services.Feed);
    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);

    return {
        PostVisibility: {
            PUBLIC: PostVisibility.PUBLIC,
            FOLLOWERS: PostVisibility.FOLLOWERS,
            ONLY_ME: PostVisibility.ONLY_ME,
        },
        Attachment: {
            id: (attachment: AttachmentView) => idOf(attachment._id),
        },
        Post: {
            id: (post: PostView) => idOf(post._id),
        },
        Query: {
            post: (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const { id } = parseArgs(postIdArgsSchema, args);
                return postService.getById(ctx.viewer?.userId, id);
            },
            feed: (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                return feedService.list(viewer.userId, parseArgs(cursorPaginationSchema, args));
            },
            userPosts: async (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const { userId, page, limit } = parseArgs(userPostsArgsSchema, args);
                const { posts, pagination } = await postService.listOfUser(ctx.viewer?.userId, userId, page, limit);
                return pageOf(posts, pagination);
            },
            myPosts: async (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                const { page, limit } = parseArgs(paginationSchema, args);
                const { posts, pagination } = await postService.listMine(viewer.userId, page, limit);
                return pageOf(posts, pagination);
            },
        },
        Mutation: {
            createPost: async (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                await limiter.assertWithin(RATE_LIMITS.createPost, `user:${viewer.userId}`);
                const input = parseArgs(createPostSchema, args["input"]);
                return postService.create(viewer.userId, input, []);
            },
            updatePost: (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                const { id } = parseArgs(postIdArgsSchema, { id: args["id"] });
                const input = parseArgs(updatePostSchema, args["input"]);
                return postService.update(viewer.userId, id, input, []);
            },
            deletePost: async (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                const { id } = parseArgs(postIdArgsSchema, args);
                await postService.delete(viewer.userId, id);
                return true;
            },
        },
    };
}
