import type { HydratedDocument, Types } from "mongoose";
import { inject, injectable } from "tsyringe";
import { cacheVersion, type ResponseCache } from "../../../lib/cache/response-cache.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { badRequest } from "../../../lib/errors/app.error.js";
import type { AttachmentView, NewAttachment } from "../../../lib/media/media.js";
import type { MediaService } from "../../../lib/media/media.service.js";
import { buildPagination, type Pagination } from "../../../lib/utils/pagination.js";
import type { CommentRepository } from "../../comment/repository/comment.repository.js";
import type { IUser, PublicUser } from "../../user/interface/user.interface.js";
import type { NotificationService } from "../../notification/service/notification.service.js";
import type { UserMapper } from "../../user/mapper/user.mapper.js";
import type { UserRepository } from "../../user/repository/user.repository.js";
import type { AccessService } from "../../user/service/access.service.js";
import { privateAccountPosts, userNotFound } from "../../user/errors.js";
import type { CreatePostDto, UpdatePostDto } from "../dto/post.dto.js";
import { PostVisibility } from "../enum/enum.js";
import {
    attachmentNotFound,
    emptyPost,
    followersOnlyPost,
    notPostOwner,
    postNotFound,
    tooManyAttachments,
} from "../errors.js";
import { POST_LIMITS, type IPost } from "../model/post.model.js";
import type { PostRepository } from "../repository/post.repository.js";

export interface PostView {
    _id: Types.ObjectId;
    content: string;
    attachments: AttachmentView[];
    visibility: PostVisibility;
    allowsComments: boolean;
    commentsCount: number;
    reactionsCount: number;
    author: PublicUser;
    isOwner: boolean;
    isEdited: boolean;
    editedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

export interface ViewablePost {
    post: HydratedDocument<IPost>;
    author: HydratedDocument<IUser>;
    isOwner: boolean;
}

const MEDIA_KINDS = ["image", "video"] as const;

const sameId = (left: Types.ObjectId | string, right: Types.ObjectId | string | undefined): boolean =>
    right !== undefined && String(left) === String(right);

@injectable()
export class PostService {
    constructor(
        @inject(TOKENS.repositories.Post) private readonly posts: PostRepository,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.services.Access) private readonly access: AccessService,
        @inject(TOKENS.repositories.Comment) private readonly comments: CommentRepository,
        @inject(TOKENS.services.Notification) private readonly notifications: NotificationService,
        @inject(TOKENS.utils.Media) private readonly media: MediaService,
        @inject(TOKENS.utils.UserMapper) private readonly mapper: UserMapper,
        @inject(TOKENS.utils.ResponseCache) private readonly responseCache: ResponseCache
    ) {}

    async authorIdOf(postId: string): Promise<string | null> {
        const authorId = await this.posts.findAuthorId(postId);
        return authorId ? String(authorId) : null;
    }

    async toView(post: HydratedDocument<IPost>, author: PublicUser, viewerId: string | undefined): Promise<PostView> {
        return {
            _id: post._id,
            content: post.content,
            attachments: await this.media.toAttachmentViews(post.attachments),
            visibility: post.visibility,
            allowsComments: post.allowsComments,
            commentsCount: post.commentsCount,
            reactionsCount: post.reactionsCount,
            author,
            isOwner: sameId(post.userId, viewerId),
            isEdited: Boolean(post.editedAt),
            editedAt: post.editedAt ?? null,
            createdAt: post.createdAt,
            updatedAt: post.updatedAt,
        };
    }

    async getViewablePost(viewerId: string | undefined, postId: string): Promise<ViewablePost> {
        const post = await this.posts.findActive(postId);
        if (!post) throw postNotFound();

        const author = await this.users.findActiveById(post.userId);
        if (!author) throw postNotFound();

        const isOwner = sameId(author._id, viewerId);
        if (isOwner) return { post, author, isOwner };

        if (!author.isVerified || post.visibility === PostVisibility.ONLY_ME) throw postNotFound();
        if (viewerId && (await this.access.isBlockedEitherWay(viewerId, author._id))) throw postNotFound();

        const followersOnly = post.visibility === PostVisibility.FOLLOWERS || author.settings.isPrivate;
        if (followersOnly && !(viewerId && (await this.access.canSeeAudienceContent(viewerId, author._id)))) {
            throw followersOnlyPost();
        }

        return { post, author, isOwner };
    }

    private async getOwnedPost(userId: string, postId: string): Promise<HydratedDocument<IPost>> {
        const { post, isOwner } = await this.getViewablePost(userId, postId);
        if (!isOwner) throw notPostOwner();
        return post;
    }

    private async authorOf(userId: string): Promise<PublicUser> {
        const user = await this.users.findActiveById(userId);
        if (!user) throw userNotFound();
        return this.mapper.toPublicUser(user);
    }

    async create(userId: string, data: CreatePostDto, files: Express.Multer.File[]): Promise<PostView> {
        if (!data.content && files.length === 0) throw emptyPost();
        if (files.length > POST_LIMITS.maxAttachments) throw tooManyAttachments(POST_LIMITS.maxAttachments);

        const author = await this.authorOf(userId);
        const attachments = await this.media.storeFiles(files, { userId, folder: "posts", kinds: MEDIA_KINDS });

        try {
            const post = await this.posts.create({
                userId: author._id,
                content: data.content,
                visibility: data.visibility,
                allowsComments: data.allowsComments,
                attachments: attachments as unknown as IPost["attachments"],
            });
            this.responseCache.bump(cacheVersion.posts(userId));
            return this.toView(post, author, userId);
        } catch (error) {
            this.media.deleteFilesInBackground(attachments.map((item) => item.key));
            throw error;
        }
    }

    async listMine(
        userId: string,
        page: number,
        limit: number
    ): Promise<{ posts: PostView[]; pagination: Pagination }> {
        const [author, { posts, total }] = await Promise.all([
            this.authorOf(userId),
            this.posts.listByUser(userId, page, limit),
        ]);

        return {
            posts: await Promise.all(posts.map((post) => this.toView(post, author, userId))),
            pagination: buildPagination(page, limit, total),
        };
    }

    async listOfUser(
        viewerId: string | undefined,
        userId: string,
        page: number,
        limit: number
    ): Promise<{ posts: PostView[]; pagination: Pagination }> {
        const target = await this.users.findActiveById(userId);
        if (!target || !target.isVerified) throw userNotFound();

        let visibilities: PostVisibility[] | undefined;
        if (!sameId(target._id, viewerId)) {
            if (viewerId) await this.access.assertNotBlocked(viewerId, target._id);
            const inAudience = viewerId !== undefined && (await this.access.canSeeAudienceContent(viewerId, target._id));
            if (inAudience) visibilities = [PostVisibility.PUBLIC, PostVisibility.FOLLOWERS];
            else if (target.settings.isPrivate) throw privateAccountPosts();
            else visibilities = [PostVisibility.PUBLIC];
        }

        const [author, { posts, total }] = await Promise.all([
            this.mapper.toPublicUser(target),
            this.posts.listByUser(target._id, page, limit, visibilities),
        ]);

        return {
            posts: await Promise.all(posts.map((post) => this.toView(post, author, viewerId))),
            pagination: buildPagination(page, limit, total),
        };
    }

    async getById(viewerId: string | undefined, postId: string): Promise<PostView> {
        const { post, author } = await this.getViewablePost(viewerId, postId);
        return this.toView(post, await this.mapper.toPublicUser(author), viewerId);
    }

    async update(userId: string, postId: string, data: UpdatePostDto, files: Express.Multer.File[]): Promise<PostView> {
        const removeIds = new Set(data.removeAttachments ?? []);
        const hasFieldChanges =
            data.content !== undefined || data.visibility !== undefined || data.allowsComments !== undefined;
        if (!hasFieldChanges && removeIds.size === 0 && files.length === 0) {
            throw badRequest("Send at least one field or file to update", "NOTHING_TO_UPDATE");
        }

        const post = await this.getOwnedPost(userId, postId);

        const existingIds = new Set(post.attachments.map((item) => String(item._id)));
        if ([...removeIds].some((id) => !existingIds.has(id))) throw attachmentNotFound();

        const kept = post.attachments.filter((item) => !removeIds.has(String(item._id)));
        const removed = post.attachments.filter((item) => removeIds.has(String(item._id)));
        if (kept.length + files.length > POST_LIMITS.maxAttachments) {
            throw tooManyAttachments(POST_LIMITS.maxAttachments);
        }

        const content = data.content ?? post.content;
        if (!content && kept.length + files.length === 0) throw emptyPost();

        const added: NewAttachment[] = await this.media.storeFiles(files, { userId, folder: "posts", kinds: MEDIA_KINDS });
        const contentChanged = data.content !== undefined && data.content !== post.content;
        const attachmentsChanged = removed.length > 0 || added.length > 0;

        const $set: Record<string, unknown> = {};
        if (data.content !== undefined) $set["content"] = data.content;
        if (data.visibility !== undefined) $set["visibility"] = data.visibility;
        if (data.allowsComments !== undefined) $set["allowsComments"] = data.allowsComments;
        if (attachmentsChanged) $set["attachments"] = [...kept.map((item) => item.toObject()), ...added];
        if (contentChanged || attachmentsChanged) $set["editedAt"] = new Date();

        let updated: HydratedDocument<IPost> | null;
        try {
            updated = await this.posts.updateOwned(post._id, userId, { $set });
        } catch (error) {
            this.media.deleteFilesInBackground(added.map((item) => item.key));
            throw error;
        }

        if (!updated) {
            this.media.deleteFilesInBackground(added.map((item) => item.key));
            throw postNotFound();
        }

        this.responseCache.bump(cacheVersion.post(post._id), cacheVersion.posts(userId));
        this.media.deleteFilesInBackground(removed.map((item) => item.key));
        return this.toView(updated, await this.authorOf(userId), userId);
    }

    async delete(userId: string, postId: string): Promise<void> {
        const post = await this.getOwnedPost(userId, postId);
        const deleted = await this.posts.softDelete(post._id, userId);
        if (!deleted) throw postNotFound();

        const commentFiles = await this.comments.softDeleteByPost(post._id);
        this.responseCache.bump(cacheVersion.post(post._id), cacheVersion.posts(userId));
        this.media.deleteFilesInBackground([...deleted.attachments.map((item) => item.key), ...commentFiles]);
        await this.notifications.removeForPost(post._id);
    }
}
