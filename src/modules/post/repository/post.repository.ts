import type { ClientSession, HydratedDocument, Types, UpdateQuery } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { flooredIncrement } from "../../../lib/db/counters.js";
import { cursorFilter, type Cursor } from "../../../lib/utils/cursor.js";
import { skipFor } from "../../../lib/utils/pagination.js";
import { PostVisibility } from "../enum/enum.js";
import { Post, type IPost } from "../model/post.model.js";

type Id = Types.ObjectId | string;

@injectable()
export class PostRepository extends AbstractRepository<IPost> {
    constructor() {
        super(Post);
    }

    async findAuthorId(postId: Id): Promise<Types.ObjectId | null> {
        const row = await this.model.findById(postId, { _id: 0, userId: 1 }).lean<{ userId: Types.ObjectId }>();
        return row?.userId ?? null;
    }

    async findAuthorIds(postIds: Types.ObjectId[]): Promise<Map<string, Types.ObjectId>> {
        if (postIds.length === 0) return new Map();
        const rows = await this.model
            .find({ _id: { $in: postIds } }, { userId: 1 })
            .lean<{ _id: Types.ObjectId; userId: Types.ObjectId }[]>();
        return new Map(rows.map((row) => [String(row._id), row.userId]));
    }

    async findActive(postId: Id): Promise<HydratedDocument<IPost> | null> {
        return this.model.findOne({ _id: postId, isDeleted: false });
    }

    async listByUser(
        userId: Id,
        page: number,
        limit: number,
        visibilities?: PostVisibility[]
    ): Promise<{ posts: HydratedDocument<IPost>[]; total: number }> {
        const filter = { userId, isDeleted: false, ...(visibilities ? { visibility: { $in: visibilities } } : {}) };
        const [posts, total] = await Promise.all([
            this.model.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skipFor(page, limit)).limit(limit),
            this.model.countDocuments(filter),
        ]);
        return { posts, total };
    }

    feedFilter(viewerId: Id, authorIds: Types.ObjectId[], cursor: Cursor | undefined): Record<string, unknown> {
        return {
            userId: { $in: authorIds },
            isDeleted: false,
            ...(cursor ? { createdAt: { $lte: cursor.createdAt } } : {}),
            $and: [
                { $or: [{ userId: viewerId }, { visibility: { $in: [PostVisibility.PUBLIC, PostVisibility.FOLLOWERS] } }] },
                cursorFilter(cursor),
            ],
        };
    }

    feedQuery(viewerId: Id, authorIds: Types.ObjectId[], cursor: Cursor | undefined, limit: number) {
        return this.model
            .find(this.feedFilter(viewerId, authorIds, cursor))
            .sort({ createdAt: -1, _id: -1 })
            .limit(limit + 1);
    }

    async updateOwned(postId: Id, userId: Id, update: UpdateQuery<IPost>): Promise<HydratedDocument<IPost> | null> {
        return this.updateOne({ _id: postId, userId, isDeleted: false }, update);
    }

    async softDelete(postId: Id, userId: Id): Promise<HydratedDocument<IPost> | null> {
        return this.model.findOneAndUpdate(
            { _id: postId, userId, isDeleted: false },
            { $set: { isDeleted: true, deletedAt: new Date(), attachments: [] } },
            { returnDocument: "before" }
        );
    }

    async incrementComments(postId: Id, delta: number, session?: ClientSession): Promise<void> {
        await this.model.updateOne({ _id: postId }, flooredIncrement({ commentsCount: delta }), { session, updatePipeline: true });
    }
}
