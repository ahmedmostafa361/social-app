import type { Request, Response } from "express";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import { currentUser } from "../../../lib/middleware/auth.guard.js";
import { uploadedFiles } from "../../../lib/media/multer.js";
import { validate } from "../../../lib/validation/validation.js";
import {
    commentIdParamsSchema,
    createCommentSchema,
    listCommentsSchema,
    postIdParamsSchema,
    updateCommentSchema,
} from "../dto/comment.dto.js";
import type { CommentService } from "../service/comment.service.js";

@injectable()
export class CommentController {
    constructor(@inject(TOKENS.services.Comment) private readonly comments: CommentService) {}

    create = async (req: Request, res: Response): Promise<void> => {
        const { postId } = validate(postIdParamsSchema, req.params);
        const data = validate(createCommentSchema, req.body);
        const comment = await this.comments.create(currentUser(req), postId, data, uploadedFiles(req)[0]);
        res.status(201).json({ message: "Comment added", success: true, data: comment });
    };

    listByPost = async (req: Request, res: Response): Promise<void> => {
        const { postId } = validate(postIdParamsSchema, req.params);
        const query = validate(listCommentsSchema, req.query);
        const { comments, pagination } = await this.comments.listByPost(req.user?.userId, postId, query);
        res.status(200).json({ message: "Post comments", success: true, data: comments, pagination });
    };

    getById = async (req: Request, res: Response): Promise<void> => {
        const { commentId } = validate(commentIdParamsSchema, req.params);
        const comment = await this.comments.getById(req.user?.userId, commentId);
        res.status(200).json({ message: "Comment", success: true, data: comment });
    };

    update = async (req: Request, res: Response): Promise<void> => {
        const { commentId } = validate(commentIdParamsSchema, req.params);
        const data = validate(updateCommentSchema, req.body);
        const comment = await this.comments.update(currentUser(req).userId, commentId, data, uploadedFiles(req)[0]);
        res.status(200).json({ message: "Comment updated", success: true, data: comment });
    };

    delete = async (req: Request, res: Response): Promise<void> => {
        const { commentId } = validate(commentIdParamsSchema, req.params);
        await this.comments.delete(currentUser(req).userId, commentId);
        res.status(200).json({ message: "Comment deleted", success: true });
    };
}
