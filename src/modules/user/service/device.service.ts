import { inject, injectable } from "tsyringe";
import { runInTransaction } from "../../../lib/db/transaction.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { AppError } from "../../../lib/errors/app.error.js";
import type { SessionRepository } from "../../auth/repository/session.repository.js";
import type { UserRepository } from "../repository/user.repository.js";

@injectable()
export class DeviceService {
    constructor(
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.repositories.Session) private readonly sessions: SessionRepository
    ) {}

    async attach(userId: string, sessionId: string, token: string): Promise<void> {
        await runInTransaction(async (session) => {
            await this.sessions.claimToken(token, session);
            await this.users.pullTokenFromOthers(token, userId, session);
            await this.sessions.unsetTokenOnOthers(token, sessionId, session);
            await this.users.attachPushToken(userId, token, session);
            const linked = await this.sessions.setToken(sessionId, userId, token, session);
            if (!linked) throw new AppError("Your session has ended. Please log in again", 401, { code: "SESSION_REVOKED" });
        });
    }

    async detach(userId: string, token: string): Promise<void> {
        await runInTransaction(async (session) => {
            await this.users.removePushTokens(userId, [token], session);
            await this.sessions.unsetTokens([token], userId, session);
        });
    }
}
