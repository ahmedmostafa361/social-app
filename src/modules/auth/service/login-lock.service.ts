import { inject, injectable } from "tsyringe";
import { AUTH_LIMITS } from "../../../lib/config/constants.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import type { EmailService } from "../../../lib/email/email.service.js";
import type { ICacheProvider } from "../../../pkg/cache/cache.interface.js";
import { logger } from "../../../pkg/logger/logger.js";
import { toSeconds } from "../../../pkg/utils/time.js";
import { getAccountLockedEmail } from "../templates/auth.emails.js";

interface LockableUser {
    _id: unknown;
    email: string;
    userName: string;
    settings?: { emailNotifications?: boolean };
}

export type FailedLoginResult = { locked: true; retryAfterSeconds: number } | { locked: false; attemptsLeft: number };

const failuresKey = (userId: string) => `auth:login-failures:${userId}`;
const lockKey = (userId: string) => `auth:login-lock:${userId}`;

const warn = (action: string, error: unknown) =>
    logger.warn(`Login lock ${action} failed`, { error: error instanceof Error ? error.message : String(error) });

@injectable()
export class LoginLockService {
    private readonly lockSeconds = toSeconds(AUTH_LIMITS.lockMinutes, "minutes");

    constructor(
        @inject(TOKENS.providers.Cache) private readonly cache: ICacheProvider,
        @inject(TOKENS.utils.Email) private readonly email: EmailService
    ) {}

    async getLockRemainingSeconds(userId: string): Promise<number> {
        if (!this.cache.isReady()) return 0;
        try {
            const ttl = await this.cache.ttl(lockKey(userId));
            if (ttl === -1) {
                await this.cache.expire(lockKey(userId), this.lockSeconds);
                return this.lockSeconds;
            }
            return ttl > 0 ? ttl : 0;
        } catch (error) {
            warn("read", error);
            return 0;
        }
    }

    async registerFailure(user: LockableUser): Promise<FailedLoginResult> {
        const userId = String(user._id);
        if (!this.cache.isReady()) return { locked: false, attemptsLeft: AUTH_LIMITS.maxFailedLogins };
        try {
            const attempts = await this.cache.increment(failuresKey(userId));
            if (attempts === 1) {
                await this.cache.expire(
                    failuresKey(userId),
                    toSeconds(AUTH_LIMITS.failedLoginsWindowHours, "hours")
                );
            }

            if (attempts >= AUTH_LIMITS.maxFailedLogins) {
                await this.cache.set(lockKey(userId), "1", this.lockSeconds);
                await this.cache.del(failuresKey(userId));

                if (user.settings?.emailNotifications !== false) {
                    const { subject, html } = getAccountLockedEmail(user.userName, AUTH_LIMITS.lockMinutes);
                    this.email.sendInBackground(user.email, subject, html);
                }

                return { locked: true, retryAfterSeconds: this.lockSeconds };
            }

            return { locked: false, attemptsLeft: AUTH_LIMITS.maxFailedLogins - attempts };
        } catch (error) {
            warn("write", error);
            return { locked: false, attemptsLeft: AUTH_LIMITS.maxFailedLogins };
        }
    }

    async clear(userId: string): Promise<void> {
        if (!this.cache.isReady()) return;
        try {
            await this.cache.del(failuresKey(userId), lockKey(userId));
        } catch (error) {
            warn("clear", error);
        }
    }
}
