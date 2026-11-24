import { AppError } from "../../lib/errors/app.error.js";

export const postNotFound = () => new AppError("Post not found", 404, { code: "POST_NOT_FOUND" });

export const notPostOwner = () => new AppError("Only the post owner can do this", 403, { code: "NOT_POST_OWNER" });

export const followersOnlyPost = () =>
    new AppError("This post is only visible to followers. Follow the author to see it", 403, {
        code: "FOLLOWERS_ONLY_POST",
    });

export const emptyPost = () =>
    new AppError("A post needs text or at least one attachment", 400, { code: "EMPTY_POST" });

export const tooManyAttachments = (max: number) =>
    new AppError(`A post can have at most ${max} attachments`, 400, { code: "TOO_MANY_ATTACHMENTS" });

export const attachmentNotFound = () =>
    new AppError("One or more attachments to remove were not found on this post", 400, {
        code: "ATTACHMENT_NOT_FOUND",
    });
