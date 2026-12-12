import type { Request, Response } from "express";
import { inject, injectable } from "tsyringe";
import { cacheVersion } from "../../../lib/cache/response-cache.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { currentUser } from "../../../lib/middleware/auth.guard.js";
import { uploadedFiles } from "../../../lib/media/multer.js";
import { input } from "../../../lib/validation/validate.middleware.js";
import {
    commentIdParamsSchema,
    createCommentSchema,
    createReplySchema,
    listCommentsSchema,
    listRepliesSchema,
    postIdParamsSchema,
    updateCommentSchema,
} from "../dto/comment.dto.js";
import type { CommentService } from "../service/comment.service.js";

@injectable()
export class CommentController {
    constructor(@inject(TOKENS.services.Comment) private readonly comments: CommentService) {}

    postCacheScope = async (req: Request): Promise<string[]> => {
        const { postId } = input(req, "params", postIdParamsSchema);
        const authorId = await this.comments.postAuthorIdOf(postId);
        return [cacheVersion.post(postId), ...(authorId ? [cacheVersion.user(authorId)] : [])];
    };

    commentCacheScope = async (req: Request): Promise<string[]> => {
        const { commentId } = input(req, "params", commentIdParamsSchema);
        const target = await this.comments.cacheTargetOf(commentId);
        if (!target) return [cacheVersion.comment(commentId)];
        return [
            cacheVersion.comment(commentId),
            cacheVersion.post(target.postId),
            ...(target.postAuthorId ? [cacheVersion.user(target.postAuthorId)] : []),
        ];
    };

    create = async (req: Request, res: Response): Promise<void> => {
        const { postId } = input(req, "params", postIdParamsSchema);
        const data = input(req, "body", createCommentSchema);
        const comment = await this.comments.create(currentUser(req), postId, data, uploadedFiles(req)[0]);
        res.status(201).json({ message: "Comment added", success: true, data: comment });
    };

    listByPost = async (req: Request, res: Response): Promise<void> => {
        const { postId } = input(req, "params", postIdParamsSchema);
        const query = input(req, "query", listCommentsSchema);
        const { comments, pagination } = await this.comments.listByPost(req.user?.userId, postId, query);
        res.status(200).json({ message: "Post comments", success: true, data: comments, pagination });
    };

    reply = async (req: Request, res: Response): Promise<void> => {
        const { commentId } = input(req, "params", commentIdParamsSchema);
        const data = input(req, "body", createReplySchema);
        const reply = await this.comments.reply(currentUser(req), commentId, data, uploadedFiles(req)[0]);
        res.status(201).json({ message: "Reply added", success: true, data: reply });
    };

    listReplies = async (req: Request, res: Response): Promise<void> => {
        const { commentId } = input(req, "params", commentIdParamsSchema);
        const query = input(req, "query", listRepliesSchema);
        const { comments, pagination } = await this.comments.listReplies(req.user?.userId, commentId, query);
        res.status(200).json({ message: "Comment replies", success: true, data: comments, pagination });
    };

    getById = async (req: Request, res: Response): Promise<void> => {
        const { commentId } = input(req, "params", commentIdParamsSchema);
        const comment = await this.comments.getById(req.user?.userId, commentId);
        res.status(200).json({ message: "Comment", success: true, data: comment });
    };

    update = async (req: Request, res: Response): Promise<void> => {
        const { commentId } = input(req, "params", commentIdParamsSchema);
        const data = input(req, "body", updateCommentSchema);
        const comment = await this.comments.update(currentUser(req).userId, commentId, data, uploadedFiles(req)[0]);
        res.status(200).json({ message: "Comment updated", success: true, data: comment });
    };

    delete = async (req: Request, res: Response): Promise<void> => {
        const { commentId } = input(req, "params", commentIdParamsSchema);
        await this.comments.delete(currentUser(req).userId, commentId);
        res.status(200).json({ message: "Comment deleted", success: true });
    };
}
