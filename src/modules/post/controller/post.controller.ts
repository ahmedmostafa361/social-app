import type { Request, Response } from "express";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import { currentUser } from "../../../lib/middleware/auth.guard.js";
import { uploadedFiles } from "../../../lib/media/multer.js";
import { validate } from "../../../lib/validation/validation.js";
import { createPostSchema, paginationSchema, postIdParamsSchema, updatePostSchema } from "../dto/post.dto.js";
import type { PostService } from "../service/post.service.js";

@injectable()
export class PostController {
    constructor(@inject(TOKENS.services.Post) private readonly posts: PostService) {}

    create = async (req: Request, res: Response): Promise<void> => {
        const data = validate(createPostSchema, req.body);
        const post = await this.posts.create(currentUser(req).userId, data, uploadedFiles(req));
        res.status(201).json({ message: "Post created", success: true, data: post });
    };

    listMine = async (req: Request, res: Response): Promise<void> => {
        const { page, limit } = validate(paginationSchema, req.query);
        const { posts, pagination } = await this.posts.listMine(currentUser(req).userId, page, limit);
        res.status(200).json({ message: "Your posts", success: true, data: posts, pagination });
    };

    getById = async (req: Request, res: Response): Promise<void> => {
        const { postId } = validate(postIdParamsSchema, req.params);
        const post = await this.posts.getById(req.user?.userId, postId);
        res.status(200).json({ message: "Post", success: true, data: post });
    };

    update = async (req: Request, res: Response): Promise<void> => {
        const { postId } = validate(postIdParamsSchema, req.params);
        const data = validate(updatePostSchema, req.body);
        const post = await this.posts.update(currentUser(req).userId, postId, data, uploadedFiles(req));
        res.status(200).json({ message: "Post updated", success: true, data: post });
    };

    delete = async (req: Request, res: Response): Promise<void> => {
        const { postId } = validate(postIdParamsSchema, req.params);
        await this.posts.delete(currentUser(req).userId, postId);
        res.status(200).json({ message: "Post deleted", success: true });
    };
}
