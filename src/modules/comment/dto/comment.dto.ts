import { z } from "zod";
import { formBoolean } from "../../../lib/validation/form-data.js";
import { objectIdSchema, paginationSchema } from "../../../lib/validation/validation.js";
import { COMMENT_LIMITS } from "../model/comment.model.js";

const contentSchema = z
    .string()
    .trim()
    .max(COMMENT_LIMITS.contentMaxLength, `Comment must be at most ${COMMENT_LIMITS.contentMaxLength} characters`);

export const createCommentSchema = z
    .object({
        content: contentSchema.default(""),
    })
    .strict();

export const updateCommentSchema = z
    .object({
        content: contentSchema.optional(),
        removeAttachment: formBoolean.optional(),
    })
    .strict();

export const listCommentsSchema = paginationSchema.extend({
    sort: z.enum(["newest", "oldest"]).default("newest"),
});

export const createReplySchema = createCommentSchema;

export const listRepliesSchema = paginationSchema.extend({});

export const postIdParamsSchema = z.object({
    postId: objectIdSchema("post id"),
});

export const commentIdParamsSchema = z.object({
    commentId: objectIdSchema("comment id"),
});

export const createCommentInputSchema = createCommentSchema.extend({
    postId: objectIdSchema("post id"),
    parentId: objectIdSchema("comment id").optional(),
});

export const replyPreviewSchema = z.object({
    limit: z.number().int().min(1).max(COMMENT_LIMITS.previewRepliesMax).default(3),
});

export const commentIdArgsSchema = z.object({
    id: objectIdSchema("comment id"),
});

export const postCommentsArgsSchema = listCommentsSchema.extend(postIdParamsSchema.shape);

export const commentRepliesArgsSchema = listRepliesSchema.extend(commentIdParamsSchema.shape);

export type CreateCommentDto = z.output<typeof createCommentSchema>;
export type UpdateCommentDto = z.output<typeof updateCommentSchema>;
export type ListRepliesDto = z.output<typeof listRepliesSchema>;
export type ListCommentsDto = z.output<typeof listCommentsSchema>;
