import type { ClientSession, Types } from "mongoose";
import { inject, injectable } from "tsyringe";
import { runInTransaction } from "../../../lib/db/transaction.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import type { UserRepository } from "../../user/repository/user.repository.js";
import type { SessionRepository } from "../repository/session.repository.js";

type Id = Types.ObjectId | string;

export interface RevokeScope {
    sessionId?: Id;
    exceptSessionId?: Id;
}

@injectable()
export class SessionService {
    constructor(
        @inject(TOKENS.repositories.Session) private readonly sessions: SessionRepository,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository
    ) {}

    async revoke(userId: Id, scope: RevokeScope = {}, session?: ClientSession): Promise<number> {
        const work = async (active: ClientSession): Promise<number> => {
            const rows = await this.sessions.findForRevoke(userId, scope, active);
            if (rows.length === 0) return 0;

            const deleted = await this.sessions.deleteByIds(
                rows.map((row) => row._id),
                active
            );
            const tokens = rows.flatMap((row) => (row.fcmToken ? [row.fcmToken] : []));
            await this.users.removePushTokens(userId, tokens, active);
            return deleted;
        };

        return session ? work(session) : runInTransaction(work);
    }
}
