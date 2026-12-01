import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import type { BackgroundRunner } from "../../../lib/utils/background.js";
import { logger } from "../../../pkg/logger/logger.js";
import { NoopNotificationProvider } from "../../../pkg/notification/noop.js";
import type { INotificationProvider, PushMessage } from "../../../pkg/notification/notification.interface.js";
import type { UserRepository } from "../../user/repository/user.repository.js";

@injectable()
export class PushService {
    constructor(
        @inject(TOKENS.providers.Notification) private readonly provider: INotificationProvider,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.utils.Background) private readonly background: BackgroundRunner
    ) {}

    private get enabled(): boolean {
        return !(this.provider instanceof NoopNotificationProvider);
    }

    logStatus(): void {
        if (this.enabled) logger.info("Push notifications enabled (Firebase)");
        else logger.warn("Firebase is not configured, push notifications are disabled");
    }

    async notifyUser(userId: string, message: PushMessage): Promise<void> {
        if (!this.enabled) return;

        const tokens = await this.users.getPushTokens(userId);
        if (tokens.length === 0) return;

        const result = await this.provider.send(tokens, message);
        if (result.invalidTokens.length) {
            await this.users.removePushTokens(userId, result.invalidTokens);
        }
    }

    notifyUserInBackground(userId: string, message: PushMessage): void {
        this.background.run(() => this.notifyUser(userId, message));
    }
}
