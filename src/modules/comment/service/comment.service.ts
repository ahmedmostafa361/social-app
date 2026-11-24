import { Types, type HydratedDocument } from "mongoose";
import { deleteFilesInBackground } from "../../../lib/cloud/init.js";
import { badRequest } from "../../../lib/errors/app.error.js";
import type { AuthUser } from "../../../lib/middleware/auth.guard.js";
import { storeFiles, toAttachmentView, type AttachmentView } from "../../../lib/media/media.js";
import { notifyUserInBackground } from "../../../lib/notification/notification.js";
import { buildPagination, type Pagination } from "../../../lib/utils/pagination.js";
import { postRepository } from "../../post/repository/post.repository.js";
import { postService } from "../../post/service/post.service.js";
import type { PublicUser } from "../../user/interface/user.interface.js";
import { userRepository } from "../../user/repository/user.repository.js";
import type { CreateCommentDto, ListCommentsDto, UpdateCommentDto } from "../dto/comment.dto.js";
import {
    cannotDeleteComment,
    commentNotFound,
    commentsDisabled,
    emptyComment,
    notCommentOwner,
} from "../errors.js";
import type { IComment } from "../model/comment.model.js";
import { commentRepository } from "../repository/comment.repository.js";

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
const PREVIEW_LENGTH = 80;

const sameId = (left: Types.ObjectId | string, right: Types.ObjectId | string | undefined): boolean =>
    right !== undefined && String(left) === String(right);

const preview = (content: string): string =>
    content.length > PREVIEW_LENGTH ? `${content.slice(0, PREVIEW_LENGTH - 1)}…` : content;

class CommentService {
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
            attachment: comment.attachment ? await toAttachmentView(comment.attachment) : null,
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
        const users = await userRepository.findPublicByIds(unique);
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

        const { post, isOwner } = await postService.getViewablePost(actor.userId, postId);
        if (!post.allowsComments && !isOwner) throw commentsDisabled();

        const [attachment] = await storeFiles(file ? [file] : [], {
            userId: actor.userId,
            folder: "comments",
            kinds: IMAGE_ONLY,
        });

        let comment: HydratedDocument<IComment>;
        try {
            comment = await commentRepository.create({
                postId: post._id,
                userId: new Types.ObjectId(actor.userId),
                content: data.content,
                ...(attachment ? { attachment: attachment as IComment["attachment"] } : {}),
            });
        } catch (error) {
            deleteFilesInBackground([attachment?.key]);
            throw error;
        }

        await postRepository.incrementComments(post._id, 1);

        if (!isOwner) {
            notifyUserInBackground(String(post.userId), {
                title: "New comment",
                body: `${actor.userName} commented on your post${comment.content ? `: ${preview(comment.content)}` : ""}`,
                data: { type: "comment", postId: String(post._id), commentId: String(comment._id) },
            });
        }

        return this.toView(comment, await this.authorOf(comment.userId), actor.userId, post.userId);
    }

    async listByPost(
        viewerId: string | undefined,
        postId: string,
        { page, limit, sort }: ListCommentsDto
    ): Promise<{ comments: CommentView[]; pagination: Pagination }> {
        const { post } = await postService.getViewablePost(viewerId, postId);
        const { comments, total } = await commentRepository.listByPost(post._id, page, limit, sort);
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
        const comment = await commentRepository.findActive(commentId);
        if (!comment) throw commentNotFound();

        const { post } = await postService.getViewablePost(viewerId, String(comment.postId));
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

        const comment = await commentRepository.findActive(commentId);
        if (!comment) throw commentNotFound();

        const { post } = await postService.getViewablePost(userId, String(comment.postId));
        if (!sameId(comment.userId, userId)) throw notCommentOwner();

        const content = data.content ?? comment.content;
        const keepsAttachment = Boolean(comment.attachment) && !data.removeAttachment && !file;
        if (!content && !keepsAttachment && !file) throw emptyComment();

        const [attachment] = await storeFiles(file ? [file] : [], { userId, folder: "comments", kinds: IMAGE_ONLY });
        const replacedKey = comment.attachment && (file || data.removeAttachment) ? comment.attachment.key : undefined;

        const $set: Record<string, unknown> = { content };
        if (attachment) $set["attachment"] = attachment;
        if (content !== comment.content || attachment || replacedKey) $set["editedAt"] = new Date();
        const update = { $set, ...(!attachment && data.removeAttachment ? { $unset: { attachment: 1 as const } } : {}) };

        let updated: HydratedDocument<IComment> | null;
        try {
            updated = await commentRepository.updateOne({ _id: comment._id, userId, isDeleted: false }, update);
        } catch (error) {
            deleteFilesInBackground([attachment?.key]);
            throw error;
        }

        if (!updated) {
            deleteFilesInBackground([attachment?.key]);
            throw commentNotFound();
        }

        deleteFilesInBackground([replacedKey]);
        return this.toView(updated, await this.authorOf(updated.userId), userId, post.userId);
    }

    async delete(userId: string, commentId: string): Promise<void> {
        const comment = await commentRepository.findActive(commentId);
        if (!comment) throw commentNotFound();

        const post = await postRepository.findActive(comment.postId);
        if (!post) throw commentNotFound();

        if (!sameId(comment.userId, userId) && !sameId(post.userId, userId)) throw cannotDeleteComment();

        const deleted = await commentRepository.softDelete(comment._id);
        if (!deleted) throw commentNotFound();

        await postRepository.incrementComments(post._id, -1);
        deleteFilesInBackground([deleted.attachment?.key]);
    }
}

export const commentService = new CommentService();
