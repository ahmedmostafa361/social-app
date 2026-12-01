import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import { logger } from "../../../pkg/logger/logger.js";
import { NoopNotificationProvider } from "../../../pkg/notification/noop.js";
import type { INotificationProvider, PushMessage } from "../../../pkg/notification/notification.interface.js";
import type { SessionRepository } from "../../auth/repository/session.repository.js";
import type { UserRepository } from "../../user/repository/user.repository.js";

@injectable()
export class PushService {
    constructor(
        @inject(TOKENS.providers.Notification) private readonly provider: INotificationProvider,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.repositories.Session) private readonly sessions: SessionRepository
    ) {}

    private get enabled(): boolean {
        return !(this.provider instanceof NoopNotificationProvider);
    }

    logStatus(): void {
        if (this.enabled) logger.info("Push notifications enabled (Firebase)");
        else logger.warn("Firebase is not configured, push notifications are disabled");
    }

    async sendToTokens(userId: string, tokens: string[], message: PushMessage): Promise<void> {
        if (!this.enabled || tokens.length === 0) return;

        const result = await this.provider.send(tokens, message);
        if (result.invalidTokens.length === 0) return;

        await Promise.all([
            this.users.removePushTokens(userId, result.invalidTokens),
            this.sessions.unsetTokens(result.invalidTokens),
        ]);
    }
}
