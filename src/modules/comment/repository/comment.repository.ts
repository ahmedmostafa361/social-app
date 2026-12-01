import type { ClientSession, HydratedDocument, Types } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { skipFor } from "../../../lib/utils/pagination.js";
import { Comment, type IComment } from "../model/comment.model.js";

type Id = Types.ObjectId | string;

export type CommentSort = "newest" | "oldest";

@injectable()
export class CommentRepository extends AbstractRepository<IComment> {
    constructor() {
        super(Comment);
    }

    async findActive(commentId: Id): Promise<HydratedDocument<IComment> | null> {
        return this.model.findOne({ _id: commentId, isDeleted: false });
    }

    async listByPost(
        postId: Id,
        page: number,
        limit: number,
        sort: CommentSort
    ): Promise<{ comments: HydratedDocument<IComment>[]; total: number }> {
        const filter = { postId, isDeleted: false };
        const direction = sort === "oldest" ? 1 : -1;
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
