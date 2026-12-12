import type { ClientSession, HydratedDocument, PipelineStage, Types } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { flooredIncrement } from "../../../lib/db/counters.js";
import { skipFor } from "../../../lib/utils/pagination.js";
import { Comment, type IComment } from "../model/comment.model.js";

type Id = Types.ObjectId | string;

export interface ReplyRef {
    _id: Types.ObjectId;
    attachment?: { key?: string };
}

export type CommentSort = "newest" | "oldest";

const excludeAuthors = (userIds: Id[]): Record<string, unknown> =>
    userIds.length > 0 ? { userId: { $nin: userIds } } : {};

@injectable()
export class CommentRepository extends AbstractRepository<IComment> {
    constructor() {
        super(Comment);
    }

    async findPostId(commentId: Id): Promise<Types.ObjectId | null> {
        const row = await this.model.findById(commentId, { _id: 0, postId: 1 }).lean<{ postId: Types.ObjectId }>();
        return row?.postId ?? null;
    }

    async findActive(commentId: Id): Promise<HydratedDocument<IComment> | null> {
        return this.model.findOne({ _id: commentId, isDeleted: false });
    }

    async listTopLevel(
        postId: Id,
        page: number,
        limit: number,
        sort: CommentSort,
        excludeUserIds: Id[] = []
    ): Promise<{ comments: HydratedDocument<IComment>[]; total: number }> {
        const direction = sort === "oldest" ? 1 : -1;
        const filter = { postId, parentId: null, isDeleted: false, ...excludeAuthors(excludeUserIds) };
        return this.paginate(filter, page, limit, direction);
    }

    async listReplies(
        parentId: Id,
        page: number,
        limit: number,
        excludeUserIds: Id[] = []
    ): Promise<{ comments: HydratedDocument<IComment>[]; total: number }> {
        return this.paginate({ parentId, isDeleted: false, ...excludeAuthors(excludeUserIds) }, page, limit, 1);
    }

    private async paginate(
        filter: Record<string, unknown>,
        page: number,
        limit: number,
        direction: 1 | -1
    ): Promise<{ comments: HydratedDocument<IComment>[]; total: number }> {
        const [comments, total] = await Promise.all([
            this.model
                .find(filter)
                .sort({ createdAt: direction, _id: direction })
                .skip(skipFor(page, limit))
                .limit(limit),
            this.model.countDocuments(filter),
        ]);
        return { comments, total };
    }

    async firstRepliesFor(
        parentIds: Types.ObjectId[],
        limit: number,
        excludeUserIds: Id[] = []
    ): Promise<Map<string, HydratedDocument<IComment>[]>> {
        if (parentIds.length === 0) return new Map();

        const pipeline: PipelineStage[] = [
            { $match: { parentId: { $in: parentIds }, isDeleted: false, ...excludeAuthors(excludeUserIds) } },
            { $sort: { parentId: 1, createdAt: 1, _id: 1 } },
            { $group: { _id: "$parentId", replies: { $firstN: { input: "$$ROOT", n: limit } } } },
        ];
        const groups = await this.model.aggregate<{ _id: Types.ObjectId; replies: IComment[] }>(pipeline);

        return new Map(
            groups.map((group) => [String(group._id), group.replies.map((reply) => this.model.hydrate(reply))])
        );
    }

    async addReply(parentId: Id, session?: ClientSession): Promise<boolean> {
        const result = await this.model.updateOne(
            { _id: parentId, isDeleted: false },
            flooredIncrement({ repliesCount: 1 }),
            { session, updatePipeline: true }
        );
        return result.matchedCount > 0;
    }

    async removeReply(parentId: Id, session?: ClientSession): Promise<void> {
        await this.model.updateOne({ _id: parentId }, flooredIncrement({ repliesCount: -1 }), {
            session,
            updatePipeline: true,
        });
    }

    async softDeleteWithReplies(
        commentId: Id,
        session?: ClientSession
    ): Promise<{ comment: HydratedDocument<IComment>; replies: ReplyRef[] } | null> {
        const comment = await this.model.findOneAndUpdate(
            { _id: commentId, isDeleted: false },
            { $set: { isDeleted: true, deletedAt: new Date(), repliesCount: 0 }, $unset: { attachment: 1 } },
            { returnDocument: "before", session }
        );
        if (!comment) return null;

        const replies = await this.model
            .find({ parentId: commentId, isDeleted: false })
            .select("_id attachment.key")
            .session(session ?? null)
            .lean<ReplyRef[]>();

        if (replies.length > 0) {
            await this.model.updateMany(
                { _id: { $in: replies.map((reply) => reply._id) } },
                { $set: { isDeleted: true, deletedAt: new Date() }, $unset: { attachment: 1 } },
                { session }
            );
        }
        return { comment, replies };
    }

    async softDelete(commentId: Id, session?: ClientSession): Promise<HydratedDocument<IComment> | null> {
        return this.model.findOneAndUpdate(
            { _id: commentId, isDeleted: false },
            { $set: { isDeleted: true, deletedAt: new Date() }, $unset: { attachment: 1 } },
            { returnDocument: "before", session }
        );
    }

    async softDeleteByPost(postId: Id): Promise<string[]> {
        const withFiles = await this.model
            .find({ postId, isDeleted: false, "attachment.key": { $exists: true } })
            .select("attachment.key")
            .lean<{ attachment?: { key?: string } }[]>();

        await this.model.updateMany(
            { postId, isDeleted: false },
            { $set: { isDeleted: true, deletedAt: new Date() }, $unset: { attachment: 1 } }
        );

        return withFiles.flatMap((item) => (item.attachment?.key ? [item.attachment.key] : []));
    }
}
