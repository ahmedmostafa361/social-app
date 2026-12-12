import { Types, type ClientSession, type HydratedDocument } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { skipFor } from "../../../lib/utils/pagination.js";
import { FollowStatus } from "../enum/enum.js";
import type { IFollow, PublicUserRow } from "../interface/user.interface.js";
import { Follow } from "../model/follow.model.js";
import { PUBLIC_USER_FIELDS } from "./user.repository.js";

type UserId = Types.ObjectId | string;

export interface FollowListItem {
    user: PublicUserRow;
    since: Date;
}

interface PopulatedFollow {
    _id: Types.ObjectId;
    createdAt: Date;
    acceptedAt?: Date;
    follower?: PublicUserRow | null;
    following?: PublicUserRow | null;
}

const toObjectId = (id: UserId): Types.ObjectId => (typeof id === "string" ? new Types.ObjectId(id) : id);

@injectable()
export class FollowRepository extends AbstractRepository<IFollow> {
    constructor() {
        super(Follow);
    }

    async findRelation(follower: UserId, following: UserId): Promise<HydratedDocument<IFollow> | null> {
        return this.model.findOne({ follower, following });
    }

    async isAcceptedFollower(follower: UserId, following: UserId): Promise<boolean> {
        return Boolean(await this.model.exists({ follower, following, status: FollowStatus.ACCEPTED }));
    }

    private async listBy(
        side: "follower" | "following",
        userId: UserId,
        status: FollowStatus,
        page: number,
        limit: number,
        excludeIds: UserId[]
    ): Promise<{ items: FollowListItem[]; total: number }> {
        const ownerField = side === "follower" ? "following" : "follower";
        const filter = {
            [ownerField]: userId,
            status,
            ...(excludeIds.length > 0 ? { [side]: { $nin: excludeIds } } : {}),
        };

        const [rows, total] = await Promise.all([
            this.model
                .find(filter)
                .sort({ createdAt: -1 })
                .skip(skipFor(page, limit))
                .limit(limit)
                .populate({ path: side, select: PUBLIC_USER_FIELDS, match: { isDeleted: false } })
                .lean<PopulatedFollow[]>(),
            this.model.countDocuments(filter),
        ]);

        const items = rows.flatMap((row) => {
            const user = row[side];
            return user ? [{ user, since: row.acceptedAt ?? row.createdAt }] : [];
        });

        return { items, total };
    }

    async listFollowers(userId: UserId, page: number, limit: number, excludeIds: UserId[] = []) {
        return this.listBy("follower", userId, FollowStatus.ACCEPTED, page, limit, excludeIds);
    }

    async listFollowing(userId: UserId, page: number, limit: number, excludeIds: UserId[] = []) {
        return this.listBy("following", userId, FollowStatus.ACCEPTED, page, limit, excludeIds);
    }

    async listIncomingRequests(userId: UserId, page: number, limit: number, excludeIds: UserId[] = []) {
        return this.listBy("follower", userId, FollowStatus.PENDING, page, limit, excludeIds);
    }

    async listOutgoingRequests(userId: UserId, page: number, limit: number, excludeIds: UserId[] = []) {
        return this.listBy("following", userId, FollowStatus.PENDING, page, limit, excludeIds);
    }

    async acceptAllPending(
        userId: UserId,
        session: ClientSession
    ): Promise<{ followerIds: Types.ObjectId[]; modifiedCount: number }> {
        const pending = await this.model
            .find({ following: userId, status: FollowStatus.PENDING })
            .select("follower")
            .session(session)
            .lean<{ _id: Types.ObjectId; follower: Types.ObjectId }[]>();
        if (pending.length === 0) return { followerIds: [], modifiedCount: 0 };

        const result = await this.model.updateMany(
            { _id: { $in: pending.map((row) => row._id) }, status: FollowStatus.PENDING },
            { $set: { status: FollowStatus.ACCEPTED, acceptedAt: new Date() } },
            { session }
        );

        return { followerIds: pending.map((row) => row.follower), modifiedCount: result.modifiedCount };
    }

    async relationshipMap(viewerId: UserId, targetIds: Types.ObjectId[]): Promise<Map<string, FollowStatus>> {
        if (targetIds.length === 0) return new Map();
        const rows = await this.model
            .find({ follower: viewerId, following: { $in: targetIds } })
            .select("following status")
            .lean<{ following: Types.ObjectId; status: FollowStatus }[]>();
        return new Map(rows.map((row) => [String(row.following), row.status]));
    }

    async findAcceptedFollowingIds(userId: UserId): Promise<Types.ObjectId[]> {
        const rows = await this.model
            .find({ follower: userId, status: FollowStatus.ACCEPTED })
            .select("following")
            .lean<{ following: Types.ObjectId }[]>();
        return rows.map((row) => row.following);
    }

    async findConnectedIds(userId: UserId): Promise<Types.ObjectId[]> {
        const rows = await this.model.find({ follower: userId }).select("following").lean<{ following: Types.ObjectId }[]>();
        return rows.map((row) => row.following);
    }

    async findFriendsOfFriends(
        userId: UserId,
        excludeIds: Types.ObjectId[],
        limit: number
    ): Promise<{ _id: Types.ObjectId; mutualCount: number }[]> {
        const id = toObjectId(userId);
        return this.model.aggregate<{ _id: Types.ObjectId; mutualCount: number }>([
            { $match: { follower: id, status: FollowStatus.ACCEPTED } },
            {
                $lookup: {
                    from: this.model.collection.name,
                    let: { middle: "$following" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $and: [
                                        { $eq: ["$follower", "$$middle"] },
                                        { $eq: ["$status", FollowStatus.ACCEPTED] },
                                    ],
                                },
                            },
                        },
                        { $project: { _id: 0, following: 1 } },
                    ],
                    as: "secondDegree",
                },
            },
            { $unwind: "$secondDegree" },
            { $match: { "secondDegree.following": { $nin: excludeIds } } },
            { $group: { _id: "$secondDegree.following", mutualCount: { $sum: 1 } } },
            { $sort: { mutualCount: -1, _id: 1 } },
            { $limit: limit },
        ]);
    }
}
