import { Types, type HydratedDocument } from "mongoose";
import { inject, injectable } from "tsyringe";
import { runInTransaction } from "../../../lib/db/transaction.js";
import { cacheVersion, type ResponseCache } from "../../../lib/cache/response-cache.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { badRequest } from "../../../lib/errors/app.error.js";
import type { AuthUser } from "../../../lib/middleware/auth.guard.js";
import type { AttachmentView } from "../../../lib/media/media.js";
import type { MediaService } from "../../../lib/media/media.service.js";
import { buildPagination, type Pagination } from "../../../lib/utils/pagination.js";
import { NotificationTargetType, NotificationType } from "../../notification/enum/enum.js";
import type { NotificationService } from "../../notification/service/notification.service.js";
import type { PostRepository } from "../../post/repository/post.repository.js";
import type { PostService } from "../../post/service/post.service.js";
import type { PublicUser } from "../../user/interface/user.interface.js";
import type { UserMapper } from "../../user/mapper/user.mapper.js";
import type { UserRepository } from "../../user/repository/user.repository.js";
import type { AccessService } from "../../user/service/access.service.js";
import type { CreateCommentDto, ListCommentsDto, ListRepliesDto, UpdateCommentDto } from "../dto/comment.dto.js";
import {
    cannotDeleteComment,
    commentNotFound,
    commentsDisabled,
    emptyComment,
    notCommentOwner,
} from "../errors.js";
import type { IComment } from "../model/comment.model.js";
import type { CommentRepository } from "../repository/comment.repository.js";

export interface CommentView {
    _id: Types.ObjectId;
    postId: Types.ObjectId;
    parentId: Types.ObjectId | null;
    content: string;
    attachment: AttachmentView | null;
    author: PublicUser | null;
    repliesCount: number;
    replyTo: PublicUser | null;
    isOwner: boolean;
    canDelete: boolean;
    isEdited: boolean;
    editedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

export interface ReplyOptions {
    expectedPostId?: string;
}

type OwnerOf = (comment: HydratedDocument<IComment>) => Types.ObjectId | string | undefined;

interface DeletionOutcome {
    files: (string | undefined)[];
    commentIds: Types.ObjectId[];
}

const IMAGE_ONLY = ["image"] as const;
const sameId = (left: Types.ObjectId | string, right: Types.ObjectId | string | undefined): boolean =>
    right !== undefined && String(left) === String(right);

@injectable()
export class CommentService {
    constructor(
        @inject(TOKENS.repositories.Comment) private readonly comments: CommentRepository,
        @inject(TOKENS.repositories.Post) private readonly posts: PostRepository,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.services.Post) private readonly postService: PostService,
        @inject(TOKENS.services.Notification) private readonly notifications: NotificationService,
        @inject(TOKENS.services.Access) private readonly access: AccessService,
        @inject(TOKENS.utils.Media) private readonly media: MediaService,
        @inject(TOKENS.utils.UserMapper) private readonly mapper: UserMapper,
        @inject(TOKENS.utils.ResponseCache) private readonly responseCache: ResponseCache
    ) {}

    async postAuthorIdOf(postId: string): Promise<string | null> {
        return this.postService.authorIdOf(postId);
    }

    async cacheTargetOf(commentId: string): Promise<{ postId: string; postAuthorId: string | null } | null> {
        const postId = await this.comments.findPostId(commentId);
        if (!postId) return null;
        return { postId: String(postId), postAuthorId: await this.postService.authorIdOf(String(postId)) };
    }

    private async peopleById(ids: Types.ObjectId[]): Promise<Map<string, PublicUser>> {
        const unique = [...new Map(ids.map((id) => [String(id), id])).values()];
        const users = await this.mapper.toPublicUsers(await this.users.findPublicByIds(unique));
        return new Map(users.map((user) => [String(user._id), user]));
    }

    private async blockedFor(viewerId: string | undefined): Promise<Types.ObjectId[]> {
        return viewerId ? this.access.blockedIdsFor(viewerId) : [];
    }

    private async toViews(
        comments: HydratedDocument<IComment>[],
        viewerId: string | undefined,
        postOwner: Types.ObjectId | string | OwnerOf,
        hiddenIds: Types.ObjectId[] = []
    ): Promise<CommentView[]> {
        const ownerOf: OwnerOf = typeof postOwner === "function" ? postOwner : () => postOwner;
        const hidden = new Set(hiddenIds.map(String));
        const people = await this.peopleById(
            comments.flatMap((comment) => (comment.replyToUserId ? [comment.userId, comment.replyToUserId] : [comment.userId]))
        );

        return Promise.all(
            comments.map(async (comment) => {
                const isOwner = sameId(comment.userId, viewerId);
                return {
                    _id: comment._id,
                    postId: comment.postId,
                    parentId: comment.parentId ?? null,
                    content: comment.content,
                    attachment: comment.attachment ? await this.media.toAttachmentView(comment.attachment) : null,
                    author: people.get(String(comment.userId)) ?? null,
                    repliesCount: comment.repliesCount ?? 0,
                    replyTo:
                        comment.replyToUserId && !hidden.has(String(comment.replyToUserId))
                            ? (people.get(String(comment.replyToUserId)) ?? null)
                            : null,
                    isOwner,
                    canDelete: isOwner || sameId(ownerOf(comment) ?? "", viewerId),
                    isEdited: Boolean(comment.editedAt),
                    editedAt: comment.editedAt ?? null,
                    createdAt: comment.createdAt,
                    updatedAt: comment.updatedAt,
                };
            })
        );
    }

    private async toView(
        comment: HydratedDocument<IComment>,
        viewerId: string | undefined,
        postOwnerId: Types.ObjectId | string
    ): Promise<CommentView> {
        const [view] = await this.toViews([comment], viewerId, postOwnerId);
        return view as CommentView;
    }

    async create(
        actor: AuthUser,
        postId: string,
        data: CreateCommentDto,
        file: Express.Multer.File | undefined
    ): Promise<CommentView> {
        if (!data.content && !file) throw emptyComment();

        const { post, isOwner } = await this.postService.getViewablePost(actor.userId, postId);
        if (!post.allowsComments && !isOwner) throw commentsDisabled();

        const [attachment] = await this.media.storeFiles(file ? [file] : [], {
            userId: actor.userId,
            folder: "comments",
            kinds: IMAGE_ONLY,
        });

        let comment: HydratedDocument<IComment>;
        try {
            comment = await runInTransaction(async (session) => {
                const created = await this.comments.create(
                    {
                        postId: post._id,
                        userId: new Types.ObjectId(actor.userId),
                        content: data.content,
                        ...(attachment ? { attachment: attachment as IComment["attachment"] } : {}),
                    },
                    session
                );
                await this.posts.incrementComments(post._id, 1, session);
                return created;
            });
        } catch (error) {
            this.media.deleteFilesInBackground([attachment?.key]);
            throw error;
        }

        this.responseCache.bump(cacheVersion.post(post._id), cacheVersion.posts(post.userId));
        this.notifications.notifyInBackground({
            type: NotificationType.COMMENT,
            recipientId: post.userId,
            senderId: actor.userId,
            targetType: NotificationTargetType.COMMENT,
            targetId: comment._id,
            postId: post._id,
            preview: comment.content,
        });

        return this.toView(comment, actor.userId, post.userId);
    }

    async reply(
        actor: AuthUser,
        commentId: string,
        data: CreateCommentDto,
        file: Express.Multer.File | undefined,
        options: ReplyOptions = {}
    ): Promise<CommentView> {
        if (!data.content && !file) throw emptyComment();

        const target = await this.comments.findActive(commentId);
        if (!target) throw commentNotFound();
        if (options.expectedPostId !== undefined && !sameId(target.postId, options.expectedPostId)) {
            throw commentNotFound();
        }

        const parent = target.parentId ? await this.comments.findActive(target.parentId) : target;
        if (!parent) throw commentNotFound();

        const { post, isOwner } = await this.postService.getViewablePost(actor.userId, String(parent.postId));
        const blocked = new Set((await this.access.blockedIdsFor(actor.userId)).map(String));
        if (blocked.has(String(parent.userId)) || blocked.has(String(target.userId))) throw commentNotFound();
        if (!post.allowsComments && !isOwner) throw commentsDisabled();

        const [attachment] = await this.media.storeFiles(file ? [file] : [], {
            userId: actor.userId,
            folder: "comments",
            kinds: IMAGE_ONLY,
        });

        let reply: HydratedDocument<IComment>;
        try {
            reply = await runInTransaction(async (session) => {
                const created = await this.comments.create(
                    {
                        postId: post._id,
                        userId: new Types.ObjectId(actor.userId),
                        parentId: parent._id,
                        content: data.content,
                        ...(target.parentId ? { replyToUserId: target.userId } : {}),
                        ...(attachment ? { attachment: attachment as IComment["attachment"] } : {}),
                    },
                    session
                );
                if (!(await this.comments.addReply(parent._id, session))) throw commentNotFound();
                await this.posts.incrementComments(post._id, 1, session);
                return created;
            });
        } catch (error) {
            this.media.deleteFilesInBackground([attachment?.key]);
            throw error;
        }

        this.responseCache.bump(
            cacheVersion.comment(parent._id),
            cacheVersion.comment(target._id),
            cacheVersion.post(post._id),
            cacheVersion.posts(post.userId)
        );
        this.notifications.notifyInBackground({
            type: NotificationType.REPLY,
            recipientId: target.userId,
            senderId: actor.userId,
            targetType: NotificationTargetType.COMMENT,
            targetId: reply._id,
            postId: post._id,
            preview: reply.content,
        });

        return this.toView(reply, actor.userId, post.userId);
    }

    async listByPost(
        viewerId: string | undefined,
        postId: string,
        { page, limit, sort }: ListCommentsDto
    ): Promise<{ comments: CommentView[]; pagination: Pagination }> {
        const { post } = await this.postService.getViewablePost(viewerId, postId);
        const blocked = await this.blockedFor(viewerId);
        const { comments, total } = await this.comments.listTopLevel(post._id, page, limit, sort, blocked);

        return {
            comments: await this.toViews(comments, viewerId, post.userId, blocked),
            pagination: buildPagination(page, limit, total),
        };
    }

    async listReplies(
        viewerId: string | undefined,
        commentId: string,
        { page, limit }: ListRepliesDto
    ): Promise<{ comments: CommentView[]; pagination: Pagination }> {
        const parent = await this.comments.findActive(commentId);
        if (!parent || parent.parentId) throw commentNotFound();

        const { post } = await this.postService.getViewablePost(viewerId, String(parent.postId));
        const blocked = await this.blockedFor(viewerId);
        if (blocked.some((id) => sameId(id, String(parent.userId)))) throw commentNotFound();
        const { comments, total } = await this.comments.listReplies(parent._id, page, limit, blocked);

        return {
            comments: await this.toViews(comments, viewerId, post.userId, blocked),
            pagination: buildPagination(page, limit, total),
        };
    }

    async previewReplies(
        viewerId: string | undefined,
        parentIds: Types.ObjectId[],
        limit: number
    ): Promise<Map<string, CommentView[]>> {
        if (parentIds.length === 0) return new Map();

        const blocked = await this.blockedFor(viewerId);
        const groups = await this.comments.firstRepliesFor(parentIds, limit, blocked);
        const replies = [...groups.values()].flat();
        if (replies.length === 0) return new Map();

        const postIds = [...new Map(replies.map((reply) => [String(reply.postId), reply.postId])).values()];
        const owners = await this.posts.findAuthorIds(postIds);
        const views = await this.toViews(replies, viewerId, (reply) => owners.get(String(reply.postId)), blocked);
        const byId = new Map(views.map((view) => [String(view._id), view]));

        return new Map(
            [...groups].map(([parentId, rows]) => [
                parentId,
                rows.flatMap((row) => {
                    const view = byId.get(String(row._id));
                    return view ? [view] : [];
                }),
            ])
        );
    }

    async getById(viewerId: string | undefined, commentId: string): Promise<CommentView> {
        const comment = await this.comments.findActive(commentId);
        if (!comment) throw commentNotFound();

        const { post } = await this.postService.getViewablePost(viewerId, String(comment.postId));
        const blocked = await this.blockedFor(viewerId);
        if (blocked.some((id) => sameId(id, String(comment.userId)))) throw commentNotFound();
        const [view] = await this.toViews([comment], viewerId, post.userId, blocked);
        return view as CommentView;
    }

    async update(
        userId: string,
        commentId: string,
        data: UpdateCommentDto,
        file: Express.Multer.File | undefined
    ): Promise<CommentView> {
        if (data.content === undefined && !data.removeAttachment && !file) {
            throw badRequest("Send at least one field or file to update", "NOTHING_TO_UPDATE");
        }

        const comment = await this.comments.findActive(commentId);
        if (!comment) throw commentNotFound();

        const { post } = await this.postService.getViewablePost(userId, String(comment.postId));
        if (!sameId(comment.userId, userId)) throw notCommentOwner();

        const content = data.content ?? comment.content;
        const keepsAttachment = Boolean(comment.attachment) && !data.removeAttachment && !file;
        if (!content && !keepsAttachment && !file) throw emptyComment();

        const [attachment] = await this.media.storeFiles(file ? [file] : [], { userId, folder: "comments", kinds: IMAGE_ONLY });
        const replacedKey = comment.attachment && (file || data.removeAttachment) ? comment.attachment.key : undefined;

        const $set: Record<string, unknown> = { content };
        if (attachment) $set["attachment"] = attachment;
        if (content !== comment.content || attachment || replacedKey) $set["editedAt"] = new Date();
        const update = { $set, ...(!attachment && data.removeAttachment ? { $unset: { attachment: 1 as const } } : {}) };

        let updated: HydratedDocument<IComment> | null;
        try {
            updated = await this.comments.updateOne({ _id: comment._id, userId, isDeleted: false }, update);
        } catch (error) {
            this.media.deleteFilesInBackground([attachment?.key]);
            throw error;
        }

        if (!updated) {
            this.media.deleteFilesInBackground([attachment?.key]);
            throw commentNotFound();
        }

        this.responseCache.bump(
            cacheVersion.comment(comment._id),
            ...(comment.parentId ? [cacheVersion.comment(comment.parentId)] : []),
            cacheVersion.post(comment.postId)
        );
        this.media.deleteFilesInBackground([replacedKey]);
        return this.toView(updated, userId, post.userId);
    }

    async delete(userId: string, commentId: string): Promise<void> {
        const comment = await this.comments.findActive(commentId);
        if (!comment) throw commentNotFound();

        const post = await this.posts.findActive(comment.postId);
        if (!post) throw commentNotFound();

        if (!sameId(comment.userId, userId) && !sameId(post.userId, userId)) throw cannotDeleteComment();

        const { files, commentIds } = comment.parentId
            ? await this.deleteReply(comment, post._id)
            : await this.deleteWithReplies(comment, post._id);

        this.responseCache.bump(
            ...commentIds.map((id) => cacheVersion.comment(id)),
            ...(comment.parentId ? [cacheVersion.comment(comment.parentId)] : []),
            cacheVersion.post(post._id),
            cacheVersion.posts(post.userId)
        );
        this.media.deleteFilesInBackground(files);
        await this.notifications.removeForComments(commentIds);
    }

    private async deleteReply(reply: HydratedDocument<IComment>, postId: Types.ObjectId): Promise<DeletionOutcome> {
        const removed = await runInTransaction(async (session) => {
            const result = await this.comments.softDelete(reply._id, session);
            if (!result) throw commentNotFound();
            await this.comments.removeReply(reply.parentId as Types.ObjectId, session);
            await this.posts.incrementComments(postId, -1, session);
            return result;
        });
        return { files: [removed.attachment?.key], commentIds: [reply._id] };
    }

    private async deleteWithReplies(comment: HydratedDocument<IComment>, postId: Types.ObjectId): Promise<DeletionOutcome> {
        const removed = await runInTransaction(async (session) => {
            const result = await this.comments.softDeleteWithReplies(comment._id, session);
            if (!result) throw commentNotFound();
            await this.posts.incrementComments(postId, -(1 + result.replies.length), session);
            return result;
        });
        return {
            files: [removed.comment.attachment?.key, ...removed.replies.map((reply) => reply.attachment?.key)],
            commentIds: [comment._id, ...removed.replies.map((reply) => reply._id)],
        };
    }
}
