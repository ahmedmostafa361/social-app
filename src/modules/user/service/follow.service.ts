import { Types, type HydratedDocument } from "mongoose";
import { inject, injectable } from "tsyringe";
import { cacheVersion, type ResponseCache } from "../../../lib/cache/response-cache.js";
import { runInTransaction } from "../../../lib/db/transaction.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { buildPagination, type Pagination } from "../../../lib/utils/pagination.js";
import { NotificationTargetType, NotificationType } from "../../notification/enum/enum.js";
import type { NotificationService } from "../../notification/service/notification.service.js";
import { FollowStatus, RelationshipStatus } from "../enum/enum.js";
import {
    alreadyFollowing,
    alreadyRequested,
    cannotFollowSelf,
    followRequestNotFound,
    notAFollower,
    notFollowing,
    privateAccount,
    userNotFound,
} from "../errors.js";
import type { IUser, PublicUser } from "../interface/user.interface.js";
import type { UserMapper } from "../mapper/user.mapper.js";
import type { FollowListItem, FollowRepository } from "../repository/follow.repository.js";
import type { UserRepository } from "../repository/user.repository.js";
import type { AccessService } from "./access.service.js";

export interface UserWithRelationship extends PublicUser {
    relationship: RelationshipStatus;
}

export interface FollowListResult {
    items: { user: UserWithRelationship; since: Date }[];
    pagination: Pagination;
}

const isDuplicateKey = (error: unknown): boolean =>
    typeof error === "object" && error !== null && "code" in error && error.code === 11000;

export const toRelationship = (status: FollowStatus | undefined): RelationshipStatus => {
    if (status === FollowStatus.ACCEPTED) return RelationshipStatus.FOLLOWING;
    if (status === FollowStatus.PENDING) return RelationshipStatus.REQUESTED;
    return RelationshipStatus.NONE;
};

@injectable()
export class FollowService {
    constructor(
        @inject(TOKENS.repositories.Follow) private readonly follows: FollowRepository,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.utils.UserMapper) private readonly mapper: UserMapper,
        @inject(TOKENS.services.Notification) private readonly notifications: NotificationService,
        @inject(TOKENS.services.Access) private readonly access: AccessService,
        @inject(TOKENS.utils.ResponseCache) private readonly responseCache: ResponseCache
    ) {}

    private bumpUsers(...userIds: (Types.ObjectId | string)[]): void {
        this.responseCache.bump(...userIds.map((id) => cacheVersion.user(id)));
    }

    async getVisibleUser(userId: string): Promise<HydratedDocument<IUser>> {
        const user = await this.users.findActiveById(userId);
        if (!user || !user.isVerified) throw userNotFound();
        return user;
    }

    async canViewConnections(viewerId: string | undefined, target: HydratedDocument<IUser>): Promise<boolean> {
        if (!target.settings.isPrivate) return true;
        if (!viewerId) return false;
        return this.access.canSeeAudienceContent(viewerId, target._id);
    }

    async withRelationships(viewerId: string | undefined, users: PublicUser[]): Promise<UserWithRelationship[]> {
        if (!viewerId) return users.map((user) => ({ ...user, relationship: RelationshipStatus.NONE }));

        const map = await this.follows.relationshipMap(
            viewerId,
            users.map((user) => user._id)
        );

        return users.map((user) => {
            const id = String(user._id);
            const relationship = id === viewerId ? RelationshipStatus.SELF : toRelationship(map.get(id));
            return { ...user, relationship };
        });
    }

    private async decorateList(
        viewerId: string | undefined,
        result: { items: FollowListItem[]; total: number },
        page: number,
        limit: number
    ): Promise<FollowListResult> {
        const users = await this.withRelationships(
            viewerId,
            await this.mapper.toPublicUsers(result.items.map((item) => item.user))
        );

        return {
            items: users.map((user, index) => ({ user, since: result.items[index]?.since ?? new Date(0) })),
            pagination: buildPagination(page, limit, result.total),
        };
    }

    async follow(userId: string, targetId: string): Promise<{ relationship: RelationshipStatus }> {
        if (userId === targetId) throw cannotFollowSelf();

        const target = await this.getVisibleUser(targetId);
        await this.access.assertNotBlocked(userId, targetId);
        const status = target.settings.isPrivate ? FollowStatus.PENDING : FollowStatus.ACCEPTED;

        let followId: Types.ObjectId;
        try {
            followId = await runInTransaction(async (session) => {
                const created = await this.follows.create(
                    {
                        follower: new Types.ObjectId(userId),
                        following: target._id,
                        status,
                        ...(status === FollowStatus.ACCEPTED ? { acceptedAt: new Date() } : {}),
                    },
                    session
                );

                if (status === FollowStatus.ACCEPTED) {
                    await this.users.incrementCounters(userId, { followingCount: 1 }, session);
                    await this.users.incrementCounters(target._id, { followersCount: 1 }, session);
                }
                return created._id;
            });
        } catch (error) {
            if (!isDuplicateKey(error)) throw error;
            const existing = await this.follows.findRelation(userId, targetId);
            throw existing?.status === FollowStatus.PENDING ? alreadyRequested() : alreadyFollowing();
        }
        this.bumpUsers(userId, target._id);

        const blocked = this.access.blockError(await this.access.blockDirection(userId, targetId));
        if (blocked) {
            await this.undoFollow(followId);
            this.bumpUsers(userId, target._id);
            throw blocked;
        }

        this.notifications.notifyInBackground({
            type: status === FollowStatus.ACCEPTED ? NotificationType.FOLLOW : NotificationType.FOLLOW_REQUEST,
            recipientId: target._id,
            senderId: userId,
            targetType: NotificationTargetType.USER,
            targetId: userId,
        });

        return { relationship: toRelationship(status) };
    }

    private async undoFollow(followId: Types.ObjectId): Promise<void> {
        await runInTransaction(async (session) => {
            const removed = await this.follows.deleteOne({ _id: followId }, session);
            if (removed?.status !== FollowStatus.ACCEPTED) return;
            await this.users.incrementCounters(removed.follower, { followingCount: -1 }, session);
            await this.users.incrementCounters(removed.following, { followersCount: -1 }, session);
        });
    }

    async unfollow(userId: string, targetId: string): Promise<{ wasRequest: boolean }> {
        const result = await runInTransaction(async (session) => {
            const removed = await this.follows.deleteOne({ follower: userId, following: targetId }, session);
            if (!removed) throw notFollowing();

            if (removed.status === FollowStatus.ACCEPTED) {
                await this.users.incrementCounters(userId, { followingCount: -1 }, session);
                await this.users.incrementCounters(targetId, { followersCount: -1 }, session);
            }

            return { wasRequest: removed.status === FollowStatus.PENDING };
        });
        this.bumpUsers(userId, targetId);

        if (result.wasRequest) {
            await this.notifications.remove({
                recipientId: targetId,
                senderId: userId,
                type: NotificationType.FOLLOW_REQUEST,
                targetId: userId,
            });
        }

        return result;
    }

    async removeFollower(userId: string, followerId: string): Promise<void> {
        await runInTransaction(async (session) => {
            const removed = await this.follows.deleteOne(
                { follower: followerId, following: userId, status: FollowStatus.ACCEPTED },
                session
            );
            if (!removed) throw notAFollower();

            await this.users.incrementCounters(userId, { followersCount: -1 }, session);
            await this.users.incrementCounters(followerId, { followingCount: -1 }, session);
        });
        this.bumpUsers(userId, followerId);
    }

    async acceptRequest(userId: string, requesterId: string): Promise<void> {
        if (await this.access.isBlockedEitherWay(userId, requesterId)) throw followRequestNotFound();

        await runInTransaction(async (session) => {
            const accepted = await this.follows.updateOne(
                { follower: requesterId, following: userId, status: FollowStatus.PENDING },
                { $set: { status: FollowStatus.ACCEPTED, acceptedAt: new Date() } },
                { session }
            );
            if (!accepted) throw followRequestNotFound();

            await this.users.incrementCounters(userId, { followersCount: 1 }, session);
            await this.users.incrementCounters(requesterId, { followingCount: 1 }, session);
        });
        this.bumpUsers(userId, requesterId);

        await this.notifications.remove({
            recipientId: userId,
            senderId: requesterId,
            type: NotificationType.FOLLOW_REQUEST,
            targetId: requesterId,
        });
        this.notifications.notifyInBackground({
            type: NotificationType.FOLLOW_ACCEPTED,
            recipientId: requesterId,
            senderId: userId,
            targetType: NotificationTargetType.USER,
            targetId: userId,
        });
    }

    async declineRequest(userId: string, requesterId: string): Promise<void> {
        const removed = await this.follows.deleteOne({
            follower: requesterId,
            following: userId,
            status: FollowStatus.PENDING,
        });
        if (!removed) throw followRequestNotFound();
        this.bumpUsers(userId, requesterId);

        await this.notifications.remove({
            recipientId: userId,
            senderId: requesterId,
            type: NotificationType.FOLLOW_REQUEST,
            targetId: requesterId,
        });
    }

    async acceptAllPending(userId: string): Promise<number> {
        const { followerIds, accepted } = await runInTransaction(async (session) => {
            const { followerIds, modifiedCount } = await this.follows.acceptAllPending(userId, session);
            if (modifiedCount === 0) return { followerIds: [], accepted: 0 };

            await this.users.incrementCounters(userId, { followersCount: modifiedCount }, session);
            await this.users.incrementFollowingForMany(followerIds, 1, session);

            return { followerIds, accepted: modifiedCount };
        });

        if (accepted > 0) {
            this.bumpUsers(userId, ...followerIds);
            await this.notifications.remove({
                recipientId: userId,
                senderId: followerIds,
                type: NotificationType.FOLLOW_REQUEST,
                targetId: followerIds,
            });
            this.notifications.notifyInBackground(
                followerIds.map((followerId) => ({
                    type: NotificationType.FOLLOW_ACCEPTED,
                    recipientId: followerId,
                    senderId: userId,
                    targetType: NotificationTargetType.USER,
                    targetId: userId,
                }))
            );
        }

        return accepted;
    }

    private async connectionsTarget(
        viewerId: string | undefined,
        targetId: string
    ): Promise<{ target: HydratedDocument<IUser>; blockedIds: Types.ObjectId[] }> {
        const [target, blockedIds] = await Promise.all([
            this.getVisibleUser(targetId),
            viewerId ? this.access.blockedIdsFor(viewerId) : [],
        ]);
        if (viewerId && viewerId !== targetId) await this.access.assertNotBlocked(viewerId, targetId);
        if (!(await this.canViewConnections(viewerId, target))) throw privateAccount();
        return { target, blockedIds };
    }

    async listFollowers(
        viewerId: string | undefined,
        targetId: string,
        page: number,
        limit: number
    ): Promise<FollowListResult> {
        const { target, blockedIds } = await this.connectionsTarget(viewerId, targetId);
        const result = await this.follows.listFollowers(target._id, page, limit, blockedIds);
        return this.decorateList(viewerId, result, page, limit);
    }

    async listFollowing(
        viewerId: string | undefined,
        targetId: string,
        page: number,
        limit: number
    ): Promise<FollowListResult> {
        const { target, blockedIds } = await this.connectionsTarget(viewerId, targetId);
        const result = await this.follows.listFollowing(target._id, page, limit, blockedIds);
        return this.decorateList(viewerId, result, page, limit);
    }

    async listIncomingRequests(userId: string, page: number, limit: number): Promise<FollowListResult> {
        const result = await this.follows.listIncomingRequests(userId, page, limit, await this.access.blockedIdsFor(userId));
        return this.decorateList(userId, result, page, limit);
    }

    async listOutgoingRequests(userId: string, page: number, limit: number): Promise<FollowListResult> {
        const result = await this.follows.listOutgoingRequests(userId, page, limit, await this.access.blockedIdsFor(userId));
        return this.decorateList(userId, result, page, limit);
    }
}
