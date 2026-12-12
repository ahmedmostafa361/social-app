import { z } from "zod";
import { formArray, formBoolean } from "../../../lib/validation/form-data.js";
import { cursorPaginationSchema, objectIdSchema, paginationSchema } from "../../../lib/validation/validation.js";
import { PostVisibility } from "../enum/enum.js";
import { POST_LIMITS } from "../model/post.model.js";

const contentSchema = z
    .string()
    .trim()
    .max(POST_LIMITS.contentMaxLength, `Content must be at most ${POST_LIMITS.contentMaxLength} characters`);

export const createPostSchema = z
    .object({
        content: contentSchema.default(""),
        visibility: z.enum(PostVisibility).default(PostVisibility.PUBLIC),
        allowsComments: formBoolean.default(true),
    })
    .strict();

export const updatePostSchema = z
    .object({
        content: contentSchema.optional(),
        visibility: z.enum(PostVisibility).optional(),
        allowsComments: formBoolean.optional(),
        removeAttachments: formArray(objectIdSchema("attachment id"), POST_LIMITS.maxAttachments).optional(),
    })
    .strict();

export const postIdParamsSchema = z.object({
    postId: objectIdSchema("post id"),
});

export const postIdArgsSchema = z.object({
    id: objectIdSchema("post id"),
});

export { cursorPaginationSchema, paginationSchema };

export type CreatePostDto = z.output<typeof createPostSchema>;
export type UpdatePostDto = z.output<typeof updatePostSchema>;
