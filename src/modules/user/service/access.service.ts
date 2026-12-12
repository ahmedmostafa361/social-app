import type { Types } from "mongoose";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import type { AppError } from "../../../lib/errors/app.error.js";
import { youBlockedUser } from "../../block/errors.js";
import type { BlockRepository } from "../../block/repository/block.repository.js";
import type { FriendListRepository } from "../../friend/repository/friend-list.repository.js";
import { userNotFound } from "../errors.js";
import type { FollowRepository } from "../repository/follow.repository.js";

type Id = Types.ObjectId | string;

export type BlockDirection = "none" | "blocked_by_me" | "blocked_by_them";

@injectable()
export class AccessService {
    constructor(
        @inject(TOKENS.repositories.Block) private readonly blocks: BlockRepository,
        @inject(TOKENS.repositories.Follow) private readonly follows: FollowRepository,
        @inject(TOKENS.repositories.FriendList) private readonly friendLists: FriendListRepository
    ) {}

    async isBlockedEitherWay(first: Id, second: Id): Promise<boolean> {
        return this.blocks.existsBetween(first, second);
    }

    async blockDirection(me: Id, other: Id): Promise<BlockDirection> {
        const { blockedByFirst, blockedBySecond } = await this.blocks.findBetween(me, other);
        if (blockedBySecond) return "blocked_by_them";
        return blockedByFirst ? "blocked_by_me" : "none";
    }

    blockError(direction: BlockDirection): AppError | null {
        if (direction === "blocked_by_them") return userNotFound();
        if (direction === "blocked_by_me") return youBlockedUser();
        return null;
    }

    async assertNotBlocked(me: Id, other: Id): Promise<void> {
        const error = this.blockError(await this.blockDirection(me, other));
        if (error) throw error;
    }

    async blockedIdsFor(userId: Id): Promise<Types.ObjectId[]> {
        return this.blocks.findRelatedIds(userId);
    }

    async canSeeAudienceContent(viewerId: Id, authorId: Id): Promise<boolean> {
        if (String(viewerId) === String(authorId)) return true;

        const [blocked, follower, friend] = await Promise.all([
            this.blocks.existsBetween(viewerId, authorId),
            this.follows.isAcceptedFollower(viewerId, authorId),
            this.friendLists.isFriend(authorId, viewerId),
        ]);

        return !blocked && (follower || friend);
    }
}
