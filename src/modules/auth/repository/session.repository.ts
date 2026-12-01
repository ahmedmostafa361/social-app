import type { ClientSession, HydratedDocument, Types } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { sha256 } from "../../../pkg/utils/hash.js";
import { DeviceTokenClaim } from "../model/device-token-claim.model.js";
import { Session, type ISession } from "../model/session.model.js";

type Id = Types.ObjectId | string;

export interface SessionView {
    _id: Types.ObjectId;
    userAgent: string | null;
    ip: string | null;
    lastUsedAt: Date;
    createdAt: Date;
    expiresAt: Date;
}

@injectable()
export class SessionRepository extends AbstractRepository<ISession> {
    constructor() {
        super(Session);
    }

    async findActive(sessionId: Id): Promise<HydratedDocument<ISession> | null> {
        return this.model.findOne({ _id: sessionId, expiresAt: { $gt: new Date() } });
    }

    async isActive(sessionId: Id, userId: Id): Promise<boolean> {
        return Boolean(await this.model.exists({ _id: sessionId, user: userId, expiresAt: { $gt: new Date() } }));
    }

    async rotate(
        sessionId: Id,
        currentHash: string,
        data: Pick<ISession, "refreshTokenHash" | "expiresAt" | "ip" | "userAgent">
    ): Promise<HydratedDocument<ISession> | null> {
        return this.model.findOneAndUpdate(
            { _id: sessionId, refreshTokenHash: currentHash },
            { $set: { ...data, lastUsedAt: new Date() } },
            { returnDocument: "after" }
        );
    }

    async findForRevoke(
        userId: Id,
        scope: { sessionId?: Id | undefined; exceptSessionId?: Id | undefined },
        session?: ClientSession
    ): Promise<{ _id: Types.ObjectId; fcmToken?: string }[]> {
        const filter: Record<string, unknown> = { user: userId };
        if (scope.sessionId) filter["_id"] = scope.sessionId;
        else if (scope.exceptSessionId) filter["_id"] = { $ne: scope.exceptSessionId };
        return this.model
            .find(filter)
            .select("+fcmToken")
            .session(session ?? null)
            .lean<{ _id: Types.ObjectId; fcmToken?: string }[]>();
    }

    async deleteByIds(ids: Types.ObjectId[], session?: ClientSession): Promise<number> {
        const result = await this.model.deleteMany({ _id: { $in: ids } }, { session });
        return result.deletedCount;
    }

    async claimToken(token: string, session: ClientSession): Promise<void> {
        await DeviceTokenClaim.updateOne({ _id: sha256(token) }, { $set: { claimedAt: new Date() } }, { upsert: true, session });
    }

    async unsetTokenOnOthers(token: string, keepSessionId: Id, session?: ClientSession): Promise<void> {
        await this.model.updateMany(
            { fcmToken: token, _id: { $ne: keepSessionId } },
            { $unset: { fcmToken: 1 } },
            { session }
        );
    }

    async setToken(sessionId: Id, userId: Id, token: string, session?: ClientSession): Promise<boolean> {
        const result = await this.model.updateOne(
            { _id: sessionId, user: userId },
            { $set: { fcmToken: token } },
            { session }
        );
        return result.matchedCount > 0;
    }

    async unsetTokens(tokens: string[], userId?: Id, session?: ClientSession): Promise<void> {
        if (tokens.length === 0) return;
        await this.model.updateMany(
            { fcmToken: { $in: tokens }, ...(userId ? { user: userId } : {}) },
            { $unset: { fcmToken: 1 } },
            { session }
        );
    }

    async listUserSessions(userId: Id): Promise<SessionView[]> {
        return this.model
            .find({ user: userId, expiresAt: { $gt: new Date() } })
            .select("userAgent ip lastUsedAt createdAt expiresAt")
            .sort({ lastUsedAt: -1 })
            .lean<SessionView[]>();
    }
}
