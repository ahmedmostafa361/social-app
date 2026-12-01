import type { HydratedDocument } from "mongoose";
import { inject, injectable } from "tsyringe";
import { AUTH_LIMITS } from "../../../lib/config/constants.js";
import { runInTransaction } from "../../../lib/db/transaction.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import type { EmailService } from "../../../lib/email/email.service.js";
import { AppError } from "../../../lib/errors/app.error.js";
import type { BackgroundRunner } from "../../../lib/utils/background.js";
import type { RequestMeta } from "../../../lib/utils/request-meta.js";
import { IdTokenError, type IIdTokenVerifier } from "../../../pkg/auth/id-token.interface.js";
import { comparePassword, hashPassword } from "../../../pkg/utils/hash.js";
import { maskEmail } from "../../../pkg/utils/string.js";
import type { IUser, UserJSON } from "../../user/interface/user.interface.js";
import type { UserMapper } from "../../user/mapper/user.mapper.js";
import type { UserRepository } from "../../user/repository/user.repository.js";
import type { UserService } from "../../user/service/user.service.js";
import { userNameTaken } from "../../user/errors.js";
import type { DeviceService } from "../../user/service/device.service.js";
import { NotificationTargetType, NotificationType } from "../../notification/enum/enum.js";
import type { NotificationService } from "../../notification/service/notification.service.js";
import { logger } from "../../../pkg/logger/logger.js";
import type { GoogleLoginDto, LoginDto, RegisterDto, ResetPasswordDto, VerifyAccountDto } from "../dto/auth.dto.js";
import { OtpPurpose, Provider } from "../enum/enum.js";
import {
    accountDisabled,
    accountLocked,
    googleAccountNoPassword,
    googleEmailNotVerified,
    invalidCredentials,
    otpExpired,
    sessionNotFound,
    userAlreadyExists,
    userAlreadyVerified,
    userNotVerified,
} from "../errors.js";
import type { SessionRepository, SessionView } from "../repository/session.repository.js";
import { getPasswordChangedEmail } from "../templates/auth.emails.js";
import type { LoginLockService } from "./login-lock.service.js";
import type { OtpService } from "./otp.service.js";
import type { SessionService } from "./session.service.js";
import type { AuthTokens, TokenService } from "./token.service.js";

export interface LoginResult {
    user: UserJSON;
    tokens: AuthTokens;
}

@injectable()
export class AuthService {
    private dummyHash: Promise<string> | null = null;

    constructor(
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.repositories.Session) private readonly sessions: SessionRepository,
        @inject(TOKENS.services.User) private readonly userService: UserService,
        @inject(TOKENS.services.Token) private readonly tokens: TokenService,
        @inject(TOKENS.services.Otp) private readonly otps: OtpService,
        @inject(TOKENS.services.LoginLock) private readonly loginLock: LoginLockService,
        @inject(TOKENS.services.Session) private readonly sessionService: SessionService,
        @inject(TOKENS.services.Device) private readonly devices: DeviceService,
        @inject(TOKENS.services.Notification) private readonly notifications: NotificationService,
        @inject(TOKENS.utils.Email) private readonly email: EmailService,
        @inject(TOKENS.utils.Background) private readonly background: BackgroundRunner,
        @inject(TOKENS.utils.UserMapper) private readonly mapper: UserMapper,
        @inject(TOKENS.providers.GoogleVerifier) private readonly google: IIdTokenVerifier
    ) {}

    private async verifyGoogleToken(idToken: string) {
        try {
            return await this.google.verify(idToken);
        } catch (error) {
            if (!(error instanceof IdTokenError)) throw error;
            if (error.reason === "not_configured") {
                throw new AppError("Google sign-in is not configured", 503, { code: "GOOGLE_NOT_CONFIGURED" });
            }
            throw new AppError("Invalid or expired Google token", 401, { code: "INVALID_GOOGLE_TOKEN" });
        }
    }

    private async burnPasswordCheck(password: string): Promise<void> {
        this.dummyHash ??= hashPassword("timing-safe-placeholder-Password1");
        await comparePassword(password, await this.dummyHash);
    }

    private async issueLogin(
        user: HydratedDocument<IUser>,
        meta: RequestMeta,
        fcmToken: string | undefined
    ): Promise<LoginResult> {
        const updated = await this.users.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
        const { sessionId, tokens } = await this.tokens.createSession(user._id, meta);

        if (fcmToken) {
            try {
                await this.devices.attach(String(user._id), sessionId, fcmToken);
            } catch (error) {
                logger.warn("Could not attach the device token at login", {
                    userId: String(user._id),
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }

        this.notifications.notifyInBackground({
            type: NotificationType.NEW_LOGIN,
            recipientId: user._id,
            senderId: null,
            targetType: NotificationTargetType.SESSION,
            targetId: sessionId,
            excludeTokens: fcmToken ? [fcmToken] : [],
        });

        return { user: await this.mapper.toUserJSON(updated ?? user), tokens };
    }

    async register(data: RegisterDto): Promise<{ user: UserJSON; emailSent: boolean }> {
        if (await this.users.findByEmail(data.email)) throw userAlreadyExists();
        if (await this.users.userNameExists(data.userName)) throw userNameTaken();

        const user = await this.users.create({
            ...data,
            password: await hashPassword(data.password),
            provider: Provider.LOCAL,
        });

        let emailSent = true;
        try {
            await this.otps.send(user.email, OtpPurpose.VERIFY_EMAIL);
        } catch {
            emailSent = false;
        }

        return { user: await this.mapper.toUserJSON(user), emailSent };
    }

    async verifyAccount({ email, code }: VerifyAccountDto): Promise<UserJSON> {
        const user = await this.users.findByEmail(email);
        if (!user || user.isDeleted) throw otpExpired();
        if (user.isVerified) throw userAlreadyVerified();

        await this.otps.verify(email, OtpPurpose.VERIFY_EMAIL, code);

        const updated = await this.users.updateOne({ _id: user._id }, { $set: { isVerified: true } });
        return this.mapper.toUserJSON(updated ?? user);
    }

    private sendOtpInBackground(email: string, purpose: OtpPurpose, isEligible: (user: IUser) => boolean): void {
        this.background.run(async () => {
            const user = await this.users.findByEmail(email);
            if (!user || user.isDeleted || !isEligible(user)) return;
            await this.otps.send(email, purpose, { skipIfCoolingDown: true });
        });
    }

    resendVerification(email: string): void {
        this.sendOtpInBackground(email, OtpPurpose.VERIFY_EMAIL, (user) => !user.isVerified);
    }

    forgotPassword(email: string): void {
        this.sendOtpInBackground(email, OtpPurpose.RESET_PASSWORD, () => true);
    }

    async resetPassword({ email, code, newPassword }: ResetPasswordDto): Promise<void> {
        await this.otps.verify(email, OtpPurpose.RESET_PASSWORD, code);

        const user = await this.users.findByEmail(email);
        if (!user || user.isDeleted) throw otpExpired();

        await this.users.updateOne(
            { _id: user._id },
            {
                $set: {
                    password: await hashPassword(newPassword),
                    passwordChangedAt: new Date(),
                    isVerified: true,
                },
            }
        );

        await Promise.all([
            this.sessionService.revoke(user._id),
            this.loginLock.clear(String(user._id)),
        ]);

        if (user.settings.emailNotifications) {
            const { subject, html } = getPasswordChangedEmail(user.userName);
            this.email.sendInBackground(user.email, subject, html);
        }
    }

    async login({ email, password, fcmToken }: LoginDto, meta: RequestMeta): Promise<LoginResult> {
        const user = await this.users.findByEmail(email, true);
        if (!user) {
            await this.burnPasswordCheck(password);
            throw invalidCredentials();
        }

        const userId = String(user._id);
        const lockRemaining = await this.loginLock.getLockRemainingSeconds(userId);
        if (lockRemaining > 0) throw accountLocked(lockRemaining);

        if (!user.password) throw googleAccountNoPassword();

        if (!(await comparePassword(password, user.password))) {
            const result = await this.loginLock.registerFailure(user);
            if (result.locked) throw accountLocked(result.retryAfterSeconds);
            throw invalidCredentials(result.attemptsLeft);
        }

        await this.loginLock.clear(userId);

        if (user.isDeleted) throw accountDisabled();
        if (!user.isVerified) throw userNotVerified();

        return this.issueLogin(user, meta, fcmToken);
    }

    async loginWithGoogle({ idToken, fcmToken }: GoogleLoginDto, meta: RequestMeta): Promise<LoginResult & { isNewUser: boolean }> {
        const payload = await this.verifyGoogleToken(idToken);
        if (!payload.email || payload.email_verified !== true) throw googleEmailNotVerified();

        const email = payload.email.toLowerCase();
        const existing = await this.users.findByEmail(email);

        if (existing?.isDeleted) throw accountDisabled();

        if (existing && !existing.isVerified) {
            const linked = await runInTransaction(async (session) => {
                const updated = await this.users.updateOne(
                    { _id: existing._id },
                    {
                        $set: { provider: Provider.GOOGLE, isVerified: true, googleId: payload.sub },
                        $unset: { password: 1 },
                    },
                    { session, runValidators: false }
                );
                await this.sessionService.revoke(existing._id, {}, session);
                return updated;
            });
            return { ...(await this.issueLogin(linked ?? existing, meta, fcmToken)), isNewUser: false };
        }

        if (existing) {
            const linked =
                (await this.users.updateOne(
                    { _id: existing._id },
                    { $set: { isVerified: true, googleId: payload.sub } }
                )) ?? existing;
            return { ...(await this.issueLogin(linked, meta, fcmToken)), isNewUser: false };
        }

        const fallback = email.split("@")[0] ?? "user";
        const created = await this.users.create({
            email,
            userName: await this.userService.generateUniqueUserName(payload.given_name ?? fallback),
            provider: Provider.GOOGLE,
            googleId: payload.sub,
            isVerified: true,
        });

        return { ...(await this.issueLogin(created, meta, fcmToken)), isNewUser: true };
    }

    async refresh(refreshToken: string | undefined, meta: RequestMeta): Promise<AuthTokens> {
        return this.tokens.rotate(refreshToken, meta);
    }

    async logout(userId: string, sessionId: string): Promise<void> {
        await this.sessionService.revoke(userId, { sessionId });
    }

    async logoutAll(userId: string): Promise<{ revokedSessions: number }> {
        return { revokedSessions: await this.sessionService.revoke(userId) };
    }

    async listSessions(userId: string, currentSessionId: string): Promise<(SessionView & { isCurrent: boolean })[]> {
        const sessions = await this.sessions.listUserSessions(userId);
        return sessions.map((session) => ({ ...session, isCurrent: String(session._id) === currentSessionId }));
    }

    async revokeSession(userId: string, sessionId: string): Promise<void> {
        const revoked = await this.sessionService.revoke(userId, { sessionId });
        if (revoked === 0) throw sessionNotFound();
    }

    otpInfo(email: string) {
        return { email: maskEmail(email), codeExpiresInMinutes: AUTH_LIMITS.otpExpiresMinutes };
    }
}
