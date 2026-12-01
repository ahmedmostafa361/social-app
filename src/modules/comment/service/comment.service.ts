import { Types, type HydratedDocument } from "mongoose";
import { inject, injectable } from "tsyringe";
import { runInTransaction } from "../../../lib/db/transaction.js";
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
import type { CreateCommentDto, ListCommentsDto, UpdateCommentDto } from "../dto/comment.dto.js";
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
    content: string;
    attachment: AttachmentView | null;
    author: PublicUser | null;
    isOwner: boolean;
    canDelete: boolean;
    isEdited: boolean;
    editedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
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
        @inject(TOKENS.utils.Media) private readonly media: MediaService,
        @inject(TOKENS.utils.UserMapper) private readonly mapper: UserMapper
    ) {}

    private async toView(
        comment: HydratedDocument<IComment>,
        author: PublicUser | null,
        viewerId: string | undefined,
        postOwnerId: Types.ObjectId | string
    ): Promise<CommentView> {
        const isOwner = sameId(comment.userId, viewerId);
        return {
            _id: comment._id,
            postId: comment.postId,
            content: comment.content,
            attachment: comment.attachment ? await this.media.toAttachmentView(comment.attachment) : null,
            author,
            isOwner,
            canDelete: isOwner || sameId(postOwnerId, viewerId),
            isEdited: Boolean(comment.editedAt),
            editedAt: comment.editedAt ?? null,
            createdAt: comment.createdAt,
            updatedAt: comment.updatedAt,
        };
    }

    private async authorsById(ids: Types.ObjectId[]): Promise<Map<string, PublicUser>> {
        const unique = [...new Map(ids.map((id) => [String(id), id])).values()];
        const users = await this.mapper.toPublicUsers(await this.users.findPublicByIds(unique));
        return new Map(users.map((user) => [String(user._id), user]));
    }

    private async authorOf(userId: Types.ObjectId): Promise<PublicUser | null> {
        return (await this.authorsById([userId])).get(String(userId)) ?? null;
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

        this.notifications.notifyInBackground({
            type: NotificationType.COMMENT,
            recipientId: post.userId,
            senderId: actor.userId,
            targetType: NotificationTargetType.COMMENT,
            targetId: comment._id,
            postId: post._id,
            preview: comment.content,
        });

        return this.toView(comment, await this.authorOf(comment.userId), actor.userId, post.userId);
    }

    async listByPost(
        viewerId: string | undefined,
        postId: string,
        { page, limit, sort }: ListCommentsDto
    ): Promise<{ comments: CommentView[]; pagination: Pagination }> {
        const { post } = await this.postService.getViewablePost(viewerId, postId);
        const { comments, total } = await this.comments.listByPost(post._id, page, limit, sort);
        const authors = await this.authorsById(comments.map((comment) => comment.userId));

        return {
            comments: await Promise.all(
                comments.map((comment) =>
                    this.toView(comment, authors.get(String(comment.userId)) ?? null, viewerId, post.userId)
                )
            ),
            pagination: buildPagination(page, limit, total),
        };
    }

    async getById(viewerId: string | undefined, commentId: string): Promise<CommentView> {
        const comment = await this.comments.findActive(commentId);
        if (!comment) throw commentNotFound();

        const { post } = await this.postService.getViewablePost(viewerId, String(comment.postId));
        return this.toView(comment, await this.authorOf(comment.userId), viewerId, post.userId);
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

        this.media.deleteFilesInBackground([replacedKey]);
        return this.toView(updated, await this.authorOf(updated.userId), userId, post.userId);
    }

    async delete(userId: string, commentId: string): Promise<void> {
        const comment = await this.comments.findActive(commentId);
        if (!comment) throw commentNotFound();

        const post = await this.posts.findActive(comment.postId);
        if (!post) throw commentNotFound();

        if (!sameId(comment.userId, userId) && !sameId(post.userId, userId)) throw cannotDeleteComment();

        const deleted = await runInTransaction(async (session) => {
            const removed = await this.comments.softDelete(comment._id, session);
            if (!removed) throw commentNotFound();
            await this.posts.incrementComments(post._id, -1, session);
            return removed;
        });
        this.media.deleteFilesInBackground([deleted.attachment?.key]);
        await this.notifications.remove({
            recipientId: post.userId,
            senderId: comment.userId,
            type: NotificationType.COMMENT,
            targetId: comment._id,
        });
    }
}
