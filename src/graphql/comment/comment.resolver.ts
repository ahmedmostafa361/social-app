import type { DependencyContainer } from "tsyringe";
import { RATE_LIMITS } from "../../lib/config/constants.js";
import { TOKENS } from "../../lib/di/tokens.js";
import type { AttachmentView } from "../../lib/media/media.js";
import type { RateLimiter } from "../../lib/middleware/rate-limit.js";
import {
    commentIdArgsSchema,
    commentRepliesArgsSchema,
    createCommentInputSchema,
    postCommentsArgsSchema,
    replyPreviewSchema,
    updateCommentSchema,
} from "../../modules/comment/dto/comment.dto.js";
import type { CommentService, CommentView } from "../../modules/comment/service/comment.service.js";
import { requireAuth } from "../auth.js";
import { idOf, pageOf, type Args, type Resolvers } from "../common.type.js";
import type { GraphQLContext } from "../context.js";
import { parseArgs } from "../validation.js";

export function buildCommentResolvers(container: DependencyContainer): Resolvers {
    const commentService = container.resolve<CommentService>(TOKENS.services.Comment);
    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);

    return {
        CommentSort: { NEWEST: "newest", OLDEST: "oldest" },
        CommentAttachment: {
            id: (attachment: AttachmentView) => idOf(attachment._id),
        },
        Comment: {
            id: (comment: CommentView) => idOf(comment._id),
            postId: (comment: CommentView) => idOf(comment.postId),
            parentId: (comment: CommentView) => idOf(comment.parentId),
            replies: (comment: CommentView, args: Args, ctx: GraphQLContext) => {
                const { limit } = parseArgs(replyPreviewSchema, args);
                if (comment.parentId || comment.repliesCount === 0) return [];
                return ctx.loaders.replyPreview.load({ parentId: comment._id, limit });
            },
        },
        Query: {
            comments: async (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const { postId, ...query } = parseArgs(postCommentsArgsSchema, args);
                const { comments, pagination } = await commentService.listByPost(ctx.viewer?.userId, postId, query);
                return pageOf(comments, pagination);
            },
            replies: async (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const { commentId, ...query } = parseArgs(commentRepliesArgsSchema, args);
                const { comments, pagination } = await commentService.listReplies(ctx.viewer?.userId, commentId, query);
                return pageOf(comments, pagination);
            },
            comment: (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const { id } = parseArgs(commentIdArgsSchema, args);
                return commentService.getById(ctx.viewer?.userId, id);
            },
        },
        Mutation: {
            createComment: async (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                await limiter.assertWithin(RATE_LIMITS.createComment, `user:${viewer.userId}`);
                const { postId, parentId, content } = parseArgs(createCommentInputSchema, args["input"]);
                return parentId
                    ? commentService.reply(viewer, parentId, { content }, undefined, { expectedPostId: postId })
                    : commentService.create(viewer, postId, { content }, undefined);
            },
            updateComment: (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                const { id } = parseArgs(commentIdArgsSchema, { id: args["id"] });
                const input = parseArgs(updateCommentSchema, args["input"]);
                return commentService.update(viewer.userId, id, input, undefined);
            },
            deleteComment: async (_parent: unknown, args: Args, ctx: GraphQLContext) => {
                const viewer = requireAuth(ctx);
                const { id } = parseArgs(commentIdArgsSchema, args);
                await commentService.delete(viewer.userId, id);
                return true;
            },
        },
    };
}
