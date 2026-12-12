import type { HydratedDocument, Types } from "mongoose";
import { inject, injectable } from "tsyringe";
import { cacheVersion, type ResponseCache } from "../../../lib/cache/response-cache.js";
import { runInTransaction } from "../../../lib/db/transaction.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { AppError } from "../../../lib/errors/app.error.js";
import type { BackgroundRunner } from "../../../lib/utils/background.js";
import { buildPagination, type Pagination } from "../../../lib/utils/pagination.js";
import { youBlockedUser } from "../../block/errors.js";
import { NotificationTargetType, NotificationType } from "../../notification/enum/enum.js";
import type { NotificationService } from "../../notification/service/notification.service.js";
import { privateAccount, userNotFound } from "../../user/errors.js";
import type { IUser, PublicUser } from "../../user/interface/user.interface.js";
import type { UserMapper } from "../../user/mapper/user.mapper.js";
import type { UserRepository } from "../../user/repository/user.repository.js";
import type { AccessService } from "../../user/service/access.service.js";
import type { FollowService } from "../../user/service/follow.service.js";
import { FriendshipStatus } from "../enum/enum.js";
import {
    alreadyFriends,
    cannotFriendSelf,
    friendLimitReached,
    friendRequestExists,
    friendRequestNotFound,
    notFriends,
} from "../errors.js";
import type { FriendListRepository } from "../repository/friend-list.repository.js";
import type { FriendRequestRepository, FriendRequestRow } from "../repository/friend-request.repository.js";

export interface FriendRequestItem {
    user: PublicUser;
    since: Date;
}

const isDuplicateKey = (error: unknown): boolean =>
    typeof error === "object" && error !== null && "code" in error && error.code === 11000;

const isCode = (error: unknown, code: string): boolean => error instanceof AppError && error.code === code;

const idOf = (value: Types.ObjectId | string): string => String(value);

@injectable()
export class FriendService {
    constructor(
        @inject(TOKENS.repositories.FriendRequest) private readonly requests: FriendRequestRepository,
        @inject(TOKENS.repositories.FriendList) private readonly lists: FriendListRepository,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.services.Access) private readonly access: AccessService,
        @inject(TOKENS.services.Follow) private readonly follows: FollowService,
        @inject(TOKENS.services.Notification) private readonly notifications: NotificationService,
        @inject(TOKENS.utils.UserMapper) private readonly mapper: UserMapper,
        @inject(TOKENS.utils.Background) private readonly background: BackgroundRunner,
        @inject(TOKENS.utils.ResponseCache) private readonly responseCache: ResponseCache
    ) {}

    private bumpUsers(first: string, second: string): void {
        this.responseCache.bump(cacheVersion.user(first), cacheVersion.user(second));
    }

    private async getVisibleUser(userId: string): Promise<HydratedDocument<IUser>> {
        const user = await this.users.findActiveById(userId);
        if (!user || !user.isVerified) throw userNotFound();
        return user;
    }

    private async assertNotBlocked(me: string, other: string): Promise<void> {
        await this.access.assertNotBlocked(me, other);
    }

    private async lookup(me: string, other: string) {
        const [direction, isFriend, pending] = await Promise.all([
            this.access.blockDirection(me, other),
            this.lists.isFriend(me, other),
            this.requests.findBetween(me, other),
        ]);
        return { direction, isFriend, pending };
    }

    async statusBetween(me: string, other: string): Promise<FriendshipStatus> {
        const { direction, isFriend, pending } = await this.lookup(me, other);
        if (direction !== "none") return FriendshipStatus.BLOCKED;
        if (isFriend) return FriendshipStatus.FRIENDS;
        if (!pending) return FriendshipStatus.NONE;
        return idOf(pending.senderId) === me ? FriendshipStatus.REQUEST_SENT : FriendshipStatus.REQUEST_RECEIVED;
    }

    async profileStatus(viewerId: string | undefined, targetId: string): Promise<FriendshipStatus> {
        if (!viewerId || viewerId === targetId) return FriendshipStatus.NONE;
        return this.statusBetween(viewerId, targetId);
    }

    async getStatus(me: string, targetId: string): Promise<{ status: FriendshipStatus }> {
        if (me === targetId) throw cannotFriendSelf();
        await this.getVisibleUser(targetId);
        return { status: await this.statusBetween(me, targetId) };
    }

    async mutualCount(me: string, targetId: string): Promise<{ count: number }> {
        if (me === targetId) throw cannotFriendSelf();
        await this.getVisibleUser(targetId);
        await this.assertNotBlocked(me, targetId);
        return { count: await this.lists.mutualCount(me, targetId) };
    }

    async sendRequest(me: string, targetId: string): Promise<{ status: FriendshipStatus; created: boolean }> {
        if (me === targetId) throw cannotFriendSelf();
        await this.getVisibleUser(targetId);

        for (let attempt = 0; attempt < 2; attempt += 1) {
            const { direction, isFriend, pending } = await this.lookup(me, targetId);

            if (direction === "blocked_by_them") throw userNotFound();
            if (direction === "blocked_by_me") throw youBlockedUser();
            if (isFriend) throw alreadyFriends();

            if (pending) {
                if (idOf(pending.senderId) === me) throw friendRequestExists();
                if (await this.tryAccept(me, targetId)) return { status: FriendshipStatus.FRIENDS, created: false };
                continue;
            }

            const [meFull, targetFull] = await Promise.all([this.lists.isFull(me), this.lists.isFull(targetId)]);
            if (meFull || targetFull) throw friendLimitReached();

            let created: { _id: Types.ObjectId };
            try {
                created = await this.requests.insert(me, targetId);
            } catch (error) {
                if (!isDuplicateKey(error)) throw error;
                continue;
            }
            this.bumpUsers(me, targetId);

            const blocked = this.access.blockError(await this.access.blockDirection(me, targetId));
            if (blocked) {
                await this.requests.deleteById(created._id);
                this.bumpUsers(me, targetId);
                throw blocked;
            }

            this.notifyRequest(me, targetId);
            return { status: FriendshipStatus.REQUEST_SENT, created: true };
        }

        throw friendRequestExists();
    }

    private async tryAccept(me: string, senderId: string): Promise<boolean> {
        try {
            await this.acceptRequest(me, senderId);
            return true;
        } catch (error) {
            if (isCode(error, "FRIEND_REQUEST_NOT_FOUND")) return false;
            throw error;
        }
    }

    private notifyRequest(senderId: string, receiverId: string): void {
        const key = { recipientId: receiverId, senderId, type: NotificationType.FRIEND_REQUEST, targetId: senderId };
        this.background.run(async () => {
            if (!(await this.requests.existsFrom(senderId, receiverId))) return;
            await this.notifications.notify({ ...key, targetType: NotificationTargetType.USER });
            if (!(await this.requests.existsFrom(senderId, receiverId))) await this.notifications.remove(key);
        });
    }

    async acceptRequest(me: string, senderId: string): Promise<void> {
        await this.getVisibleUser(senderId);
        await this.assertNotBlocked(me, senderId);
        await this.lists.ensure([me, senderId]);

        await runInTransaction(async (session) => {
            const removed = await this.requests.deleteFrom(senderId, me, session);
            if (!removed) throw friendRequestNotFound();
            if (!(await this.lists.addFriend(me, senderId, session))) throw friendLimitReached();
            if (!(await this.lists.addFriend(senderId, me, session))) throw friendLimitReached();
        });
        this.bumpUsers(me, senderId);

        await this.notifications.remove({
            recipientId: me,
            senderId,
            type: NotificationType.FRIEND_REQUEST,
            targetId: senderId,
        });
        this.notifications.notifyInBackground({
            type: NotificationType.FRIEND_ACCEPTED,
            recipientId: senderId,
            senderId: me,
            targetType: NotificationTargetType.USER,
            targetId: me,
        });
    }

    async declineRequest(me: string, senderId: string): Promise<void> {
        if (!(await this.requests.deleteFrom(senderId, me))) throw friendRequestNotFound();
        this.bumpUsers(me, senderId);
        await this.notifications.remove({
            recipientId: me,
            senderId,
            type: NotificationType.FRIEND_REQUEST,
            targetId: senderId,
        });
    }

    async cancelRequest(me: string, receiverId: string): Promise<void> {
        if (!(await this.requests.deleteFrom(me, receiverId))) throw friendRequestNotFound();
        this.bumpUsers(me, receiverId);
        await this.notifications.remove({
            recipientId: receiverId,
            senderId: me,
            type: NotificationType.FRIEND_REQUEST,
            targetId: me,
        });
    }

    async unfriend(me: string, friendId: string): Promise<void> {
        await runInTransaction(async (session) => {
            if (!(await this.lists.removeFriend(me, friendId, session))) throw notFriends();
            await this.lists.removeFriend(friendId, me, session);
        });
        this.bumpUsers(me, friendId);
    }

    private async requestItems(
        rows: FriendRequestRow[],
        pick: (row: FriendRequestRow) => Types.ObjectId
    ): Promise<FriendRequestItem[]> {
        const users = await this.mapper.toPublicUsers(await this.users.findPublicByIds(rows.map(pick)));
        const byId = new Map(users.map((user) => [idOf(user._id), user]));

        return rows.flatMap((row) => {
            const user = byId.get(idOf(pick(row)));
            return user ? [{ user, since: row.createdAt }] : [];
        });
    }

    async listIncoming(me: string, page: number, limit: number): Promise<{ items: FriendRequestItem[]; pagination: Pagination }> {
        const { rows, total } = await this.requests.listIncoming(me, page, limit);
        return {
            items: await this.requestItems(rows, (row) => row.senderId),
            pagination: buildPagination(page, limit, total),
        };
    }

    async listOutgoing(me: string, page: number, limit: number): Promise<{ items: FriendRequestItem[]; pagination: Pagination }> {
        const { rows, total } = await this.requests.listOutgoing(me, page, limit);
        return {
            items: await this.requestItems(rows, (row) => row.receiverId),
            pagination: buildPagination(page, limit, total),
        };
    }

    private async friendsOf(userId: string, page: number, limit: number): Promise<{ items: PublicUser[]; pagination: Pagination }> {
        const { ids, total } = await this.lists.page(userId, page, limit);
        const users = await this.mapper.toPublicUsers(await this.users.findPublicByIds(ids));
        const byId = new Map(users.map((user) => [idOf(user._id), user]));

        return {
            items: ids.flatMap((id) => byId.get(idOf(id)) ?? []),
            pagination: buildPagination(page, limit, total),
        };
    }

    async listMine(me: string, page: number, limit: number) {
        return this.friendsOf(me, page, limit);
    }

    async listOf(viewerId: string | undefined, targetId: string, page: number, limit: number) {
        const target = await this.getVisibleUser(targetId);
        if (viewerId && viewerId !== targetId) await this.assertNotBlocked(viewerId, targetId);
        if (!(await this.follows.canViewConnections(viewerId, target))) throw privateAccount();
        return this.friendsOf(targetId, page, limit);
    }
}
