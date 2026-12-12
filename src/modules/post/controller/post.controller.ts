import type { Request, Response } from "express";
import { inject, injectable } from "tsyringe";
import { cacheVersion } from "../../../lib/cache/response-cache.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { currentUser } from "../../../lib/middleware/auth.guard.js";
import { uploadedFiles } from "../../../lib/media/multer.js";
import { input } from "../../../lib/validation/validate.middleware.js";
import { userIdParamsSchema } from "../../user/dto/user.dto.js";
import { createPostSchema, cursorPaginationSchema, paginationSchema, postIdParamsSchema, updatePostSchema } from "../dto/post.dto.js";
import type { FeedService } from "../service/feed.service.js";
import type { PostService } from "../service/post.service.js";

@injectable()
export class PostController {
    constructor(
        @inject(TOKENS.services.Post) private readonly posts: PostService,
        @inject(TOKENS.services.Feed) private readonly feeds: FeedService
    ) {}

    ownPostsCacheScope = (req: Request): string[] => [cacheVersion.posts(currentUser(req).userId)];

    postCacheScope = async (req: Request): Promise<string[]> => {
        const { postId } = input(req, "params", postIdParamsSchema);
        const authorId = await this.posts.authorIdOf(postId);
        return [cacheVersion.post(postId), ...(authorId ? [cacheVersion.user(authorId)] : [])];
    };

    feed = async (req: Request, res: Response): Promise<void> => {
        const query = input(req, "query", cursorPaginationSchema);
        const { items, nextCursor, hasNextPage } = await this.feeds.list(currentUser(req).userId, query);
        res.status(200).json({ message: "Feed", success: true, data: items, pagination: { nextCursor, hasNextPage } });
    };

    listOfUser = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        const { page, limit } = input(req, "query", paginationSchema);
        const { posts, pagination } = await this.posts.listOfUser(req.user?.userId, userId, page, limit);
        res.status(200).json({ message: "Posts", success: true, data: posts, pagination });
    };

    create = async (req: Request, res: Response): Promise<void> => {
        const data = input(req, "body", createPostSchema);
        const post = await this.posts.create(currentUser(req).userId, data, uploadedFiles(req));
        res.status(201).json({ message: "Post created", success: true, data: post });
    };

    listMine = async (req: Request, res: Response): Promise<void> => {
        const { page, limit } = input(req, "query", paginationSchema);
        const { posts, pagination } = await this.posts.listMine(currentUser(req).userId, page, limit);
        res.status(200).json({ message: "Your posts", success: true, data: posts, pagination });
    };

    getById = async (req: Request, res: Response): Promise<void> => {
        const { postId } = input(req, "params", postIdParamsSchema);
        const post = await this.posts.getById(req.user?.userId, postId);
        res.status(200).json({ message: "Post", success: true, data: post });
    };

    update = async (req: Request, res: Response): Promise<void> => {
        const { postId } = input(req, "params", postIdParamsSchema);
        const data = input(req, "body", updatePostSchema);
        const post = await this.posts.update(currentUser(req).userId, postId, data, uploadedFiles(req));
        res.status(200).json({ message: "Post updated", success: true, data: post });
    };

    delete = async (req: Request, res: Response): Promise<void> => {
        const { postId } = input(req, "params", postIdParamsSchema);
        await this.posts.delete(currentUser(req).userId, postId);
        res.status(200).json({ message: "Post deleted", success: true });
    };
}
