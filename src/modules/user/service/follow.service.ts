import { Types, type HydratedDocument } from "mongoose";
import { inject, injectable } from "tsyringe";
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
        @inject(TOKENS.services.Access) private readonly access: AccessService
    ) {}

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
        const status = target.settings.isPrivate ? FollowStatus.PENDING : FollowStatus.ACCEPTED;

        try {
            await runInTransaction(async (session) => {
                await this.follows.create(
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
            });
        } catch (error) {
            if (!isDuplicateKey(error)) throw error;
            const existing = await this.follows.findRelation(userId, targetId);
            throw existing?.status === FollowStatus.PENDING ? alreadyRequested() : alreadyFollowing();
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
    }

    async acceptRequest(userId: string, requesterId: string): Promise<void> {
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

    async listFollowers(
        viewerId: string | undefined,
        targetId: string,
        page: number,
        limit: number
    ): Promise<FollowListResult> {
        const target = await this.getVisibleUser(targetId);
        if (!(await this.canViewConnections(viewerId, target))) throw privateAccount();
        const result = await this.follows.listFollowers(target._id, page, limit);
        return this.decorateList(viewerId, result, page, limit);
    }

    async listFollowing(
        viewerId: string | undefined,
        targetId: string,
        page: number,
        limit: number
    ): Promise<FollowListResult> {
        const target = await this.getVisibleUser(targetId);
        if (!(await this.canViewConnections(viewerId, target))) throw privateAccount();
        const result = await this.follows.listFollowing(target._id, page, limit);
        return this.decorateList(viewerId, result, page, limit);
    }

    async listIncomingRequests(userId: string, page: number, limit: number): Promise<FollowListResult> {
        const result = await this.follows.listIncomingRequests(userId, page, limit);
        return this.decorateList(userId, result, page, limit);
    }

    async listOutgoingRequests(userId: string, page: number, limit: number): Promise<FollowListResult> {
        const result = await this.follows.listOutgoingRequests(userId, page, limit);
        return this.decorateList(userId, result, page, limit);
    }
}
