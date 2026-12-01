import type { Request, Response } from "express";
import { inject, injectable } from "tsyringe";
import { clearAuthCookies, setAuthCookies } from "../../../lib/auth/cookies.js";
import { REFRESH_COOKIE } from "../../../lib/config/constants.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { currentUser } from "../../../lib/middleware/auth.guard.js";
import { requestMeta } from "../../../lib/utils/request-meta.js";
import { input } from "../../../lib/validation/validate.middleware.js";
import {
    emailOnlySchema,
    googleLoginSchema,
    loginSchema,
    refreshTokenSchema,
    registerSchema,
    resetPasswordSchema,
    sessionParamsSchema,
    verifyAccountSchema,
} from "../dto/auth.dto.js";
import type { AuthService, LoginResult } from "../service/auth.service.js";

const readRefreshCookie = (req: Request): string | undefined => {
    const cookies: Record<string, unknown> | undefined = req.cookies;
    const value = cookies?.[REFRESH_COOKIE];
    return typeof value === "string" && value ? value : undefined;
};

@injectable()
export class AuthController {
    constructor(@inject(TOKENS.services.Auth) private readonly auth: AuthService) {}

    private sendLogin(res: Response, result: LoginResult, extra: Record<string, unknown> = {}): void {
        setAuthCookies(res, result.tokens);
        res.status(200).json({
            message: "Logged in successfully",
            success: true,
            data: { user: result.user, ...result.tokens, ...extra },
        });
    }

    register = async (req: Request, res: Response): Promise<void> => {
        const data = input(req, "body", registerSchema);
        const { user, emailSent } = await this.auth.register(data);
        res.status(201).json({
            message: emailSent
                ? "Account created. Check your email for the verification code"
                : "Account created, but we couldn't send the verification email. Request a new code from /api/auth/resend-verification",
            success: true,
            data: { user, verification: emailSent ? this.auth.otpInfo(data.email) : null },
        });
    };

    verifyAccount = async (req: Request, res: Response): Promise<void> => {
        const data = input(req, "body", verifyAccountSchema);
        const user = await this.auth.verifyAccount(data);
        res.status(200).json({ message: "Email verified successfully. You can log in now", success: true, data: user });
    };

    resendVerification = async (req: Request, res: Response): Promise<void> => {
        const { email } = input(req, "body", emailOnlySchema);
        this.auth.resendVerification(email);
        res.status(200).json({
            message: "If an unverified account matches this email, we sent it a new code",
            success: true,
        });
    };

    login = async (req: Request, res: Response): Promise<void> => {
        const data = input(req, "body", loginSchema);
        const result = await this.auth.login(data, requestMeta(req));
        this.sendLogin(res, result);
    };

    loginWithGoogle = async (req: Request, res: Response): Promise<void> => {
        const data = input(req, "body", googleLoginSchema);
        const { isNewUser, ...result } = await this.auth.loginWithGoogle(data, requestMeta(req));
        this.sendLogin(res, result, { isNewUser });
    };

    refreshToken = async (req: Request, res: Response): Promise<void> => {
        const body = input(req, "body", refreshTokenSchema);
        const tokens = await this.auth.refresh(body.refreshToken ?? readRefreshCookie(req), requestMeta(req));
        setAuthCookies(res, tokens);
        res.status(200).json({ message: "Tokens refreshed", success: true, data: tokens });
    };

    forgotPassword = async (req: Request, res: Response): Promise<void> => {
        const { email } = input(req, "body", emailOnlySchema);
        this.auth.forgotPassword(email);
        res.status(200).json({
            message: "If an account matches this email, we sent it a password reset code",
            success: true,
        });
    };

    resetPassword = async (req: Request, res: Response): Promise<void> => {
        const data = input(req, "body", resetPasswordSchema);
        await this.auth.resetPassword(data);
        clearAuthCookies(res);
        res.status(200).json({
            message: "Password reset successfully. Please log in with your new password",
            success: true,
        });
    };

    logout = async (req: Request, res: Response): Promise<void> => {
        const { userId, sessionId } = currentUser(req);
        await this.auth.logout(userId, sessionId);
        clearAuthCookies(res);
        res.status(200).json({ message: "Logged out", success: true });
    };

    logoutAll = async (req: Request, res: Response): Promise<void> => {
        const data = await this.auth.logoutAll(currentUser(req).userId);
        clearAuthCookies(res);
        res.status(200).json({ message: "Logged out from all devices", success: true, data });
    };

    listSessions = async (req: Request, res: Response): Promise<void> => {
        const { userId, sessionId } = currentUser(req);
        const sessions = await this.auth.listSessions(userId, sessionId);
        res.status(200).json({ message: "Active sessions", success: true, data: sessions });
    };

    revokeSession = async (req: Request, res: Response): Promise<void> => {
        const user = currentUser(req);
        const { sessionId } = input(req, "params", sessionParamsSchema);
        await this.auth.revokeSession(user.userId, sessionId);
        if (sessionId === user.sessionId) clearAuthCookies(res);
        res.status(200).json({ message: "Session revoked", success: true });
    };
}
