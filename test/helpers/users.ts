import crypto from "node:crypto";
import { Types } from "mongoose";
import { env } from "../../src/lib/config/env.js";
import { Provider } from "../../src/modules/auth/enum/enum.js";
import { FollowStatus } from "../../src/modules/user/enum/enum.js";
import { hashPassword, sha256 } from "../../src/pkg/utils/hash.js";
import { generateRandomToken, generateToken } from "../../src/pkg/utils/token.js";
import { models } from "./db.js";

export const TEST_PASSWORD = "Password123";

let passwordHash: Promise<string> | undefined;

export interface TestUser {
    id: string;
    userName: string;
    email: string;
    password: string;
    accessToken: string;
    refreshToken: string;
    sessionId: string;
    auth: { Authorization: string };
}

export interface CreateUserOptions {
    userName?: string;
    email?: string;
    isPrivate?: boolean;
    isVerified?: boolean;
    isDeleted?: boolean;
    emailNotifications?: boolean;
    pushNotifications?: boolean;
    followersCount?: number;
    followingCount?: number;
    provider?: Provider;
    withPassword?: boolean;
}

export const signAccessToken = (userId: string, sessionId: string, expiresInSeconds = 900): string =>
    generateToken({ sub: userId, sid: sessionId, type: "access" }, env.tokens.accessSecret, expiresInSeconds);

async function openSession(userId: Types.ObjectId | string) {
    const sessionId = new Types.ObjectId();
    const secret = generateRandomToken();

    await models.Session.create({
        _id: sessionId,
        user: userId,
        refreshTokenHash: sha256(secret),
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        ip: "127.0.0.1",
        userAgent: "vitest",
        lastUsedAt: new Date(),
    });

    const accessToken = signAccessToken(String(userId), String(sessionId));
    return {
        accessToken,
        refreshToken: `${String(sessionId)}.${secret}`,
        sessionId: String(sessionId),
        auth: { Authorization: `Bearer ${accessToken}` },
    };
}

export async function createUser(options: CreateUserOptions = {}): Promise<TestUser> {
    passwordHash ??= hashPassword(TEST_PASSWORD);
    const suffix = crypto.randomBytes(3).toString("hex");
    const userName = options.userName ?? `user${suffix}`;
    const email = options.email ?? `${userName}@example.test`;
    const provider = options.provider ?? Provider.LOCAL;

    const user = await models.User.create({
        userName,
        email,
        provider,
        ...(options.withPassword === false ? {} : { password: await passwordHash }),
        isVerified: options.isVerified ?? true,
        isDeleted: options.isDeleted ?? false,
        followersCount: options.followersCount ?? 0,
        followingCount: options.followingCount ?? 0,
        settings: {
            isPrivate: options.isPrivate ?? false,
            emailNotifications: options.emailNotifications ?? true,
            pushNotifications: options.pushNotifications ?? true,
        },
    });

    return {
        id: String(user._id),
        userName: user.userName,
        email: user.email,
        password: TEST_PASSWORD,
        ...(await openSession(user._id)),
    };
}

export async function createSession(user: TestUser) {
    return openSession(user.id);
}

export async function seedFollow(
    follower: TestUser,
    following: TestUser,
    options: { status?: FollowStatus; createdAt?: Date } = {}
): Promise<void> {
    const status = options.status ?? FollowStatus.ACCEPTED;
    await models.Follow.create({
        follower: follower.id,
        following: following.id,
        status,
        ...(status === FollowStatus.ACCEPTED ? { acceptedAt: new Date() } : {}),
        ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    });
    if (status === FollowStatus.ACCEPTED) {
        await models.User.updateOne({ _id: follower.id }, { $inc: { followingCount: 1 } });
        await models.User.updateOne({ _id: following.id }, { $inc: { followersCount: 1 } });
    }
}

export async function seedBlock(blocker: TestUser, blocked: TestUser): Promise<void> {
    await models.Block.create({ blockerId: blocker.id, blockedId: blocked.id });
}

export async function seedFriends(first: TestUser, second: TestUser): Promise<void> {
    await models.FriendList.updateOne({ userId: first.id }, { $addToSet: { friends: second.id } }, { upsert: true });
    await models.FriendList.updateOne({ userId: second.id }, { $addToSet: { friends: first.id } }, { upsert: true });
}

export async function seedFriendRequest(sender: TestUser, receiver: TestUser): Promise<void> {
    await models.FriendRequest.create({
        senderId: sender.id,
        receiverId: receiver.id,
        pairKey: [sender.id, receiver.id].sort().join(":"),
    });
}

export async function seedFriendIds(user: TestUser, count: number): Promise<void> {
    const friends = Array.from({ length: count }, () => new Types.ObjectId());
    await models.FriendList.updateOne({ userId: user.id }, { $set: { friends } }, { upsert: true });
}

export async function seedMessage(from: TestUser, to: TestUser, content: string, createdAt = new Date()): Promise<string> {
    const pairKey = [from.id, to.id].sort().join(":");
    const message = await models.Message.create({ senderId: from.id, receiverId: to.id, pairKey, content, createdAt });
    const lastMessage = { _id: message._id, senderId: message.senderId, content: content.slice(0, 200), createdAt };
    await models.Conversation.updateOne(
        { pairKey },
        { $setOnInsert: { pairKey, participants: [from.id, to.id].sort().map((id) => new Types.ObjectId(id)) } },
        { upsert: true }
    );
    await models.Conversation.updateOne(
        { pairKey, $or: [{ lastMessageAt: null }, { lastMessageAt: { $lte: createdAt } }] },
        { $set: { lastMessage, lastMessageAt: createdAt } }
    );
    return String(message._id);
}
