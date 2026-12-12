import { Types, type ClientSession } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { skipFor } from "../../../lib/utils/pagination.js";
import { FRIEND_LIMITS, FriendList, type IFriendList } from "../model/friend-list.model.js";

type Id = Types.ObjectId | string;

const isDuplicateKey = (error: unknown): boolean =>
    typeof error === "object" && error !== null && "code" in error && error.code === 11000;

const toObjectId = (id: Id): Types.ObjectId => (typeof id === "string" ? new Types.ObjectId(id) : id);

@injectable()
export class FriendListRepository extends AbstractRepository<IFriendList> {
    constructor() {
        super(FriendList);
    }

    async ensure(userIds: Id[]): Promise<void> {
        for (const userId of userIds) {
            try {
                await this.model.updateOne(
                    { userId },
                    { $setOnInsert: { userId: toObjectId(userId), friends: [] } },
                    { upsert: true }
                );
            } catch (error) {
                if (!isDuplicateKey(error)) throw error;
            }
        }
    }

    async addFriend(userId: Id, friendId: Id, session?: ClientSession): Promise<boolean> {
        const result = await this.model.updateOne(
            { userId, $expr: { $lt: [{ $size: "$friends" }, FRIEND_LIMITS.maxFriends] } },
            { $addToSet: { friends: friendId } },
            { session }
        );
        return result.matchedCount > 0;
    }

    async removeFriend(userId: Id, friendId: Id, session?: ClientSession): Promise<boolean> {
        const result = await this.model.updateOne({ userId, friends: friendId }, { $pull: { friends: friendId } }, { session });
        return result.matchedCount > 0;
    }

    async findFriendIds(userId: Id): Promise<Types.ObjectId[]> {
        const row = await this.model.findOne({ userId }).select("friends").lean<{ friends?: Types.ObjectId[] }>();
        return row?.friends ?? [];
    }

    async isFriend(userId: Id, friendId: Id): Promise<boolean> {
        return this.exists({ userId, friends: friendId });
    }

    async isFull(userId: Id): Promise<boolean> {
        return this.exists({ userId, $expr: { $gte: [{ $size: "$friends" }, FRIEND_LIMITS.maxFriends] } });
    }

    async page(userId: Id, page: number, limit: number): Promise<{ ids: Types.ObjectId[]; total: number }> {
        const skip = skipFor(page, limit);
        const [row] = await this.model.aggregate<{ total: number; ids: Types.ObjectId[] }>([
            { $match: { userId: toObjectId(userId) } },
            {
                $project: {
                    _id: 0,
                    total: { $size: "$friends" },
                    ids: {
                        $let: {
                            vars: { end: { $subtract: [{ $size: "$friends" }, skip] } },
                            in: {
                                $cond: [
                                    { $lte: ["$$end", 0] },
                                    [],
                                    { $slice: ["$friends", { $max: [0, { $subtract: ["$$end", limit] }] }, { $min: ["$$end", limit] }] },
                                ],
                            },
                        },
                    },
                },
            },
        ]);

        return { ids: [...(row?.ids ?? [])].reverse(), total: row?.total ?? 0 };
    }

    async mutualCount(first: Id, second: Id): Promise<number> {
        const [row] = await this.model.aggregate<{ count: number }>([
            { $match: { userId: { $in: [toObjectId(first), toObjectId(second)] } } },
            { $group: { _id: null, lists: { $push: "$friends" } } },
            {
                $project: {
                    _id: 0,
                    count: {
                        $size: {
                            $setIntersection: [
                                { $ifNull: [{ $arrayElemAt: ["$lists", 0] }, []] },
                                { $ifNull: [{ $arrayElemAt: ["$lists", 1] }, []] },
                            ],
                        },
                    },
                },
            },
        ]);
        return row?.count ?? 0;
    }
}
