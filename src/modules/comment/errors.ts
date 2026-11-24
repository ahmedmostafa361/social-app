import { AppError } from "../../lib/errors/app.error.js";

export const commentNotFound = () => new AppError("Comment not found", 404, { code: "COMMENT_NOT_FOUND" });

export const notCommentOwner = () =>
    new AppError("Only the comment owner can edit this comment", 403, { code: "NOT_COMMENT_OWNER" });

export const cannotDeleteComment = () =>
    new AppError("Only the comment owner or the post owner can delete this comment", 403, {
        code: "CANNOT_DELETE_COMMENT",
    });

export const commentsDisabled = () =>
    new AppError("Comments are turned off for this post", 403, { code: "COMMENTS_DISABLED" });

export const emptyComment = () =>
    new AppError("A comment needs text or an image", 400, { code: "EMPTY_COMMENT" });
