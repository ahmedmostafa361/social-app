import type { ClientSession, HydratedDocument, Types } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { flooredIncrement } from "../../../lib/db/counters.js";
import { skipFor } from "../../../lib/utils/pagination.js";
import type { IUser, PublicUserRow } from "../interface/user.interface.js";
import { User } from "../model/user.model.js";

export const PUBLIC_USER_FIELDS = "userName bio profilePicture settings.isPrivate followersCount followingCount";

const MAX_PUSH_TOKENS = 10;

type UserId = Types.ObjectId | string;

export const buildSearchFilter = (regex: string, excludeIds: UserId[]) => ({
    isDeleted: false,
    isVerified: true,
    _id: { $nin: excludeIds },
    userName: { $regex: regex },
});

@injectable()
export class UserRepository extends AbstractRepository<IUser> {
    constructor() {
        super(User);
    }

    async findByEmail(email: string, withPassword = false): Promise<HydratedDocument<IUser> | null> {
        const query = this.model.findOne({ email });
        return withPassword ? query.select("+password") : query;
    }

    async findActiveById(id: UserId, withPassword = false): Promise<HydratedDocument<IUser> | null> {
        const query = this.model.findOne({ _id: id, isDeleted: false });
        return withPassword ? query.select("+password") : query;
    }

    async findActiveByUserName(userName: string): Promise<HydratedDocument<IUser> | null> {
        return this.model.findOne({ userName: userName.toLowerCase(), isDeleted: false, isVerified: true });
    }

    async userNameExists(userName: string, excludeUserId?: UserId): Promise<boolean> {
        const filter: Record<string, unknown> = { userName: userName.toLowerCase() };
        if (excludeUserId) filter["_id"] = { $ne: excludeUserId };
        return Boolean(await this.model.exists(filter));
    }

    async incrementCounters(
        id: UserId,
        counters: { followersCount?: number; followingCount?: number },
        session?: ClientSession
    ): Promise<void> {
        await this.model.updateOne({ _id: id }, flooredIncrement(counters), { session, updatePipeline: true });
    }

    async incrementFollowingForMany(ids: Types.ObjectId[], delta: number, session?: ClientSession): Promise<void> {
        if (ids.length === 0) return;
        await this.model.updateMany({ _id: { $in: ids } }, flooredIncrement({ followingCount: delta }), { session, updatePipeline: true });
    }

    searchQuery(params: { regex: string; excludeIds: UserId[]; page: number; limit: number }) {
        return this.model
            .find(buildSearchFilter(params.regex, params.excludeIds))
            .select(PUBLIC_USER_FIELDS)
            .sort({ followersCount: -1, userName: 1 })
            .skip(skipFor(params.page, params.limit))
            .limit(params.limit);
    }

    async search(params: {
        regex: string;
        excludeIds: UserId[];
        page: number;
        limit: number;
    }): Promise<{ users: PublicUserRow[]; total: number }> {
        const [users, total] = await Promise.all([
            this.searchQuery(params).lean<PublicUserRow[]>(),
            this.model.countDocuments(buildSearchFilter(params.regex, params.excludeIds)),
        ]);

        return { users, total };
    }

    async findPopular(excludeIds: UserId[], limit: number): Promise<PublicUserRow[]> {
        return this.model
            .find({ isDeleted: false, isVerified: true, _id: { $nin: excludeIds } })
            .select(PUBLIC_USER_FIELDS)
            .sort({ followersCount: -1, createdAt: -1 })
            .limit(limit)
            .lean<PublicUserRow[]>();
    }

    async findActiveIds(ids: UserId[]): Promise<Types.ObjectId[]> {
        if (ids.length === 0) return [];
        const rows = await this.model
            .find({ _id: { $in: ids }, isDeleted: false, isVerified: true })
            .select("_id")
            .lean<{ _id: Types.ObjectId }[]>();
        return rows.map((row) => row._id);
    }

    async findPublicByIds(ids: Types.ObjectId[]): Promise<PublicUserRow[]> {
        return this.model
            .find({ _id: { $in: ids }, isDeleted: false, isVerified: true })
            .select(PUBLIC_USER_FIELDS)
            .lean<PublicUserRow[]>();
    }

    async findUserName(id: UserId): Promise<string | null> {
        const user = await this.model.findOne({ _id: id }).select("userName").lean<{ userName: string }>();
        return user?.userName ?? null;
    }

    async findPushTarget(id: UserId): Promise<{ pushNotifications: boolean; tokens: string[] } | null> {
        const user = await this.model
            .findOne({ _id: id, isDeleted: false })
            .select("+fcmTokens settings.pushNotifications")
            .lean<{ fcmTokens?: string[]; settings?: { pushNotifications?: boolean } }>();
        if (!user) return null;
        return { pushNotifications: user.settings?.pushNotifications !== false, tokens: user.fcmTokens ?? [] };
    }

    async pullTokenFromOthers(token: string, exceptUserId: UserId, session?: ClientSession): Promise<void> {
        await this.model.updateMany({ fcmTokens: token, _id: { $ne: exceptUserId } }, { $pull: { fcmTokens: token } }, { session });
    }

    async attachPushToken(id: UserId, token: string, session?: ClientSession): Promise<void> {
        await this.model.updateOne(
            { _id: id },
            [
                {
                    $set: {
                        fcmTokens: {
                            $slice: [
                                {
                                    $concatArrays: [
                                        {
                                            $filter: {
                                                input: { $ifNull: ["$fcmTokens", []] },
                                                cond: { $ne: ["$$this", { $literal: token }] },
                                            },
                                        },
                                        [{ $literal: token }],
                                    ],
                                },
                                -MAX_PUSH_TOKENS,
                            ],
                        },
                    },
                },
            ],
            { session, updatePipeline: true }
        );
    }

    async removePushTokens(id: UserId, tokens: string[], session?: ClientSession): Promise<void> {
        if (tokens.length === 0) return;
        await this.model.updateOne({ _id: id }, { $pull: { fcmTokens: { $in: tokens } } }, { session });
    }

    async setProfilePicture(id: UserId, key: string | null): Promise<HydratedDocument<IUser> | null> {
        return this.model.findOneAndUpdate(
            { _id: id, isDeleted: false },
            key ? { $set: { profilePicture: key } } : { $unset: { profilePicture: 1 } },
            { returnDocument: "before" }
        );
    }
}
