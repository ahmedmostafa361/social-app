import type { ClientSession } from "mongoose";
import { inject, injectable } from "tsyringe";
import { cacheVersion, type ResponseCache } from "../../../lib/cache/response-cache.js";
import { runInTransaction } from "../../../lib/db/transaction.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import type { BackgroundRunner } from "../../../lib/utils/background.js";
import { buildPagination, type Pagination } from "../../../lib/utils/pagination.js";
import type { FriendListRepository } from "../../friend/repository/friend-list.repository.js";
import type { FriendRequestRepository } from "../../friend/repository/friend-request.repository.js";
import type { NotificationService } from "../../notification/service/notification.service.js";
import { FollowStatus } from "../../user/enum/enum.js";
import { userNotFound } from "../../user/errors.js";
import type { PublicUser } from "../../user/interface/user.interface.js";
import type { UserMapper } from "../../user/mapper/user.mapper.js";
import type { FollowRepository } from "../../user/repository/follow.repository.js";
import type { UserRepository } from "../../user/repository/user.repository.js";
import { alreadyBlocked, cannotBlockSelf, notBlocked } from "../errors.js";
import type { BlockRepository } from "../repository/block.repository.js";

export interface BlockedUserItem {
    user: PublicUser;
    blockedAt: Date;
}

const isDuplicateKey = (error: unknown): boolean =>
    typeof error === "object" && error !== null && "code" in error && error.code === 11000;

@injectable()
export class BlockService {
    constructor(
        @inject(TOKENS.repositories.Block) private readonly blocks: BlockRepository,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.repositories.Follow) private readonly follows: FollowRepository,
        @inject(TOKENS.repositories.FriendRequest) private readonly friendRequests: FriendRequestRepository,
        @inject(TOKENS.repositories.FriendList) private readonly friendLists: FriendListRepository,
        @inject(TOKENS.services.Notification) private readonly notifications: NotificationService,
        @inject(TOKENS.utils.UserMapper) private readonly mapper: UserMapper,
        @inject(TOKENS.utils.Background) private readonly background: BackgroundRunner,
        @inject(TOKENS.utils.ResponseCache) private readonly responseCache: ResponseCache
    ) {}

    private bumpUsers(first: string, second: string): void {
        this.responseCache.bump(cacheVersion.user(first), cacheVersion.user(second));
    }

    async block(me: string, targetId: string): Promise<{ blockedAt: Date }> {
        if (me === targetId) throw cannotBlockSelf();

        const target = await this.users.findActiveById(targetId);
        if (!target || !target.isVerified) throw userNotFound();
        if (await this.blocks.isBlockedBy(me, targetId)) throw alreadyBlocked();

        await this.friendLists.ensure([me, targetId]);

        let blockedAt: Date;
        try {
            blockedAt = await runInTransaction(async (session) => {
                const created = await this.blocks.insert(me, targetId, session);
                await this.severRelations(me, targetId, session);
                return created.createdAt;
            });
        } catch (error) {
            if (isDuplicateKey(error)) throw alreadyBlocked();
            throw error;
        }
        this.bumpUsers(me, targetId);

        await runInTransaction((session) => this.severRelations(me, targetId, session));
        this.bumpUsers(me, targetId);
        this.background.run(() => this.notifications.removeBetween(me, targetId));

        return { blockedAt };
    }

    private async severRelations(first: string, second: string, session: ClientSession): Promise<void> {
        for (const [follower, following] of [
            [first, second],
            [second, first],
        ] as const) {
            const removed = await this.follows.deleteOne({ follower, following }, session);
            if (removed?.status !== FollowStatus.ACCEPTED) continue;
            await this.users.incrementCounters(follower, { followingCount: -1 }, session);
            await this.users.incrementCounters(following, { followersCount: -1 }, session);
        }

        await this.friendRequests.deleteBetween(first, second, session);
        await this.friendLists.removeFriend(first, second, session);
        await this.friendLists.removeFriend(second, first, session);
    }

    async unblock(me: string, targetId: string): Promise<void> {
        if (me === targetId) throw cannotBlockSelf();
        if (!(await this.blocks.remove(me, targetId))) throw notBlocked();
        this.bumpUsers(me, targetId);
    }

    async list(me: string, page: number, limit: number): Promise<{ items: BlockedUserItem[]; pagination: Pagination }> {
        const { rows, total } = await this.blocks.listByBlocker(me, page, limit);
        const users = await this.mapper.toPublicUsers(
            await this.users.findPublicByIds(rows.map((row) => row.blockedId))
        );
        const byId = new Map(users.map((user) => [String(user._id), user]));

        return {
            items: rows.flatMap((row) => {
                const user = byId.get(String(row.blockedId));
                return user ? [{ user, blockedAt: row.createdAt }] : [];
            }),
            pagination: buildPagination(page, limit, total),
        };
    }
}
