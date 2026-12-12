import type { HydratedDocument, Types } from "mongoose";
import { inject, injectable } from "tsyringe";
import { cacheVersion, type ResponseCache } from "../../../lib/cache/response-cache.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import type { EmailService } from "../../../lib/email/email.service.js";
import { buildPagination, type Pagination } from "../../../lib/utils/pagination.js";
import { randomUserNameFrom } from "../../../lib/utils/username.js";
import { comparePassword, hashPassword } from "../../../pkg/utils/hash.js";
import { escapeRegex } from "../../../pkg/utils/string.js";
import type { SessionService } from "../../auth/service/session.service.js";
import { getPasswordChangedEmail } from "../../auth/templates/auth.emails.js";
import type { FriendshipStatus } from "../../friend/enum/enum.js";
import type { FriendService } from "../../friend/service/friend.service.js";
import type { ChangePasswordDto, UpdateProfileDto, UpdateSettingsDto } from "../dto/user.dto.js";
import { FollowStatus, RelationshipStatus } from "../enum/enum.js";
import {
    invalidCurrentPassword,
    passwordRequired,
    samePassword,
    userNameTaken,
    userNotFound,
} from "../errors.js";
import type { IUser, IUserSettings, PublicUser, UserJSON } from "../interface/user.interface.js";
import type { UserMapper } from "../mapper/user.mapper.js";
import type { FollowRepository } from "../repository/follow.repository.js";
import type { UserRepository } from "../repository/user.repository.js";
import type { AccessService } from "./access.service.js";
import { toRelationship, type FollowService, type UserWithRelationship } from "./follow.service.js";

export interface ProfileView extends UserWithRelationship {
    friendship: FriendshipStatus;
    followsYou: boolean;
    canViewConnections: boolean;
    joinedAt: Date;
}

export interface Suggestion {
    user: PublicUser;
    mutualCount: number;
    reason: "followed_by_people_you_follow" | "popular";
}

const NULLABLE_PROFILE_FIELDS = ["phoneNumber", "gender", "dob"] as const;

@injectable()
export class UserService {
    constructor(
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.repositories.Follow) private readonly follows: FollowRepository,
        @inject(TOKENS.services.Session) private readonly sessions: SessionService,
        @inject(TOKENS.services.Follow) private readonly followService: FollowService,
        @inject(TOKENS.services.Friend) private readonly friendService: FriendService,
        @inject(TOKENS.services.Access) private readonly access: AccessService,
        @inject(TOKENS.utils.Email) private readonly email: EmailService,
        @inject(TOKENS.utils.UserMapper) private readonly mapper: UserMapper,
        @inject(TOKENS.utils.ResponseCache) private readonly responseCache: ResponseCache
    ) {}

    private async getActiveUser(userId: string): Promise<HydratedDocument<IUser>> {
        const user = await this.users.findActiveById(userId);
        if (!user) throw userNotFound();
        return user;
    }

    async generateUniqueUserName(source: string): Promise<string> {
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const candidate = randomUserNameFrom(source);
            if (!(await this.users.userNameExists(candidate))) return candidate;
        }
        return `user${Date.now().toString(36)}`;
    }

    async getMe(userId: string): Promise<UserJSON & { pendingFollowRequests: number }> {
        const user = await this.getActiveUser(userId);
        const pendingFollowRequests = await this.follows.count({
            following: user._id,
            status: FollowStatus.PENDING,
        });
        return { ...(await this.mapper.toUserJSON(user)), pendingFollowRequests };
    }

    private async buildProfile(viewerId: string | undefined, user: HydratedDocument<IUser>): Promise<ProfileView> {
        const targetId = String(user._id);
        const isSelf = viewerId === targetId;

        const [outgoing, incoming, canViewConnections, friendship] = await Promise.all([
            viewerId && !isSelf ? this.follows.findRelation(viewerId, user._id) : null,
            viewerId && !isSelf ? this.follows.findRelation(user._id, viewerId) : null,
            this.followService.canViewConnections(viewerId, user),
            this.friendService.profileStatus(viewerId, targetId),
        ]);

        return {
            ...(await this.mapper.toPublicUser(user)),
            joinedAt: user.createdAt,
            relationship: isSelf ? RelationshipStatus.SELF : toRelationship(outgoing?.status),
            friendship,
            followsYou: incoming?.status === FollowStatus.ACCEPTED,
            canViewConnections,
        };
    }

    private async visibleProfile(viewerId: string | undefined, user: HydratedDocument<IUser>): Promise<ProfileView> {
        if (viewerId && viewerId !== String(user._id)) await this.access.assertNotBlocked(viewerId, user._id);
        return this.buildProfile(viewerId, user);
    }

    async getProfileById(viewerId: string | undefined, userId: string): Promise<ProfileView> {
        return this.visibleProfile(viewerId, await this.followService.getVisibleUser(userId));
    }

    async getProfileByUserName(viewerId: string | undefined, userName: string): Promise<ProfileView> {
        const user = await this.users.findActiveByUserName(userName);
        if (!user) throw userNotFound();
        return this.visibleProfile(viewerId, user);
    }

    async updateProfile(userId: string, data: UpdateProfileDto): Promise<UserJSON> {
        const user = await this.getActiveUser(userId);

        if (data.userName && data.userName !== user.userName) {
            if (await this.users.userNameExists(data.userName, user._id)) throw userNameTaken();
        }

        const $set: Record<string, unknown> = {};
        const $unset: Record<string, 1> = {};

        for (const [key, value] of Object.entries(data)) {
            if (value === undefined) continue;
            if (value === null && (NULLABLE_PROFILE_FIELDS as readonly string[]).includes(key)) {
                $unset[key] = 1;
            } else {
                $set[key] = value;
            }
        }

        const updated = await this.users.updateOne(
            { _id: user._id },
            {
                ...(Object.keys($set).length ? { $set } : {}),
                ...(Object.keys($unset).length ? { $unset } : {}),
            }
        );
        if (!updated) throw userNotFound();
        this.responseCache.bump(cacheVersion.user(user._id));
        return this.mapper.toUserJSON(updated);
    }

    async getSettings(userId: string): Promise<IUserSettings> {
        const user = await this.getActiveUser(userId);
        return {
            isPrivate: user.settings.isPrivate,
            emailNotifications: user.settings.emailNotifications,
            pushNotifications: user.settings.pushNotifications !== false,
        };
    }

    async updateSettings(
        userId: string,
        settings: UpdateSettingsDto
    ): Promise<IUserSettings & { acceptedFollowRequests: number }> {
        const user = await this.getActiveUser(userId);
        const wasPrivate = user.settings.isPrivate;

        const $set = Object.fromEntries(
            Object.entries(settings)
                .filter(([, value]) => value !== undefined)
                .map(([key, value]) => [`settings.${key}`, value])
        );

        const updated = await this.users.updateOne({ _id: user._id }, { $set });
        if (!updated) throw userNotFound();
        this.responseCache.bump(cacheVersion.user(user._id));

        const acceptedFollowRequests =
            wasPrivate && settings.isPrivate === false ? await this.followService.acceptAllPending(userId) : 0;

        return {
            isPrivate: updated.settings.isPrivate,
            emailNotifications: updated.settings.emailNotifications,
            pushNotifications: updated.settings.pushNotifications !== false,
            acceptedFollowRequests,
        };
    }

    async changePassword(
        userId: string,
        sessionId: string,
        { currentPassword, newPassword }: ChangePasswordDto
    ): Promise<{ otherSessionsRevoked: number }> {
        const user = await this.users.findActiveById(userId, true);
        if (!user) throw userNotFound();

        if (user.password) {
            if (!currentPassword) throw passwordRequired();
            if (!(await comparePassword(currentPassword, user.password))) throw invalidCurrentPassword();
            if (await comparePassword(newPassword, user.password)) throw samePassword();
        }

        await this.users.updateOne(
            { _id: user._id },
            { $set: { password: await hashPassword(newPassword), passwordChangedAt: new Date() } }
        );

        const otherSessionsRevoked = await this.sessions.revoke(user._id, { exceptSessionId: sessionId });

        if (user.settings.emailNotifications) {
            const { subject, html } = getPasswordChangedEmail(user.userName);
            this.email.sendInBackground(user.email, subject, html);
        }

        return { otherSessionsRevoked };
    }

    async search(
        query: string,
        viewerId: string | undefined,
        page: number,
        limit: number
    ): Promise<{ users: UserWithRelationship[]; pagination: Pagination }> {
        const excludeIds: (Types.ObjectId | string)[] = viewerId
            ? [viewerId, ...(await this.access.blockedIdsFor(viewerId))]
            : [];
        const { users, total } = await this.users.search({
            regex: `^${escapeRegex(query.toLowerCase())}`,
            excludeIds,
            page,
            limit,
        });

        return {
            users: await this.followService.withRelationships(viewerId, await this.mapper.toPublicUsers(users)),
            pagination: buildPagination(page, limit, total),
        };
    }

    async suggestions(userId: string, limit: number): Promise<Suggestion[]> {
        const user = await this.getActiveUser(userId);
        const [connected, blockedIds] = await Promise.all([
            this.follows.findConnectedIds(user._id),
            this.access.blockedIdsFor(user._id),
        ]);
        const exclude: Types.ObjectId[] = [user._id, ...connected, ...blockedIds];

        const ranked = await this.follows.findFriendsOfFriends(user._id, exclude, limit);
        const rankedUsers = await this.mapper.toPublicUsers(
            await this.users.findPublicByIds(ranked.map((row) => row._id))
        );
        const byId = new Map(rankedUsers.map((item) => [String(item._id), item]));

        const suggestions: Suggestion[] = ranked.flatMap((row) => {
            const found = byId.get(String(row._id));
            return found ? [{ user: found, mutualCount: row.mutualCount, reason: "followed_by_people_you_follow" as const }] : [];
        });

        if (suggestions.length < limit) {
            const popular = await this.mapper.toPublicUsers(
                await this.users.findPopular(
                    [...exclude, ...suggestions.map((item) => item.user._id)],
                    limit - suggestions.length
                )
            );
            suggestions.push(...popular.map((item) => ({ user: item, mutualCount: 0, reason: "popular" as const })));
        }

        return suggestions;
    }
}
