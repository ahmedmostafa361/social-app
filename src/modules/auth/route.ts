import { Router } from "express";
import type { DependencyContainer } from "tsyringe";
import { TOKENS } from "../../lib/di/tokens.js";
import type { AuthGuard } from "../../lib/middleware/auth.guard.js";
import { byIpAndEmail, type RateLimiter } from "../../lib/middleware/rate-limit.js";
import { validate } from "../../lib/validation/validate.middleware.js";
import type { AuthController } from "./controller/auth.controller.js";
import {
    emailOnlySchema,
    googleLoginSchema,
    loginSchema,
    refreshTokenSchema,
    registerSchema,
    resetPasswordSchema,
    sessionParamsSchema,
    verifyAccountSchema,
} from "./dto/auth.dto.js";

export function buildAuthRouter(container: DependencyContainer): Router {
    const router = Router();
    const authController = container.resolve<AuthController>(TOKENS.controllers.Auth);
    const { required: authGuard } = container.resolve<AuthGuard>(TOKENS.utils.AuthGuard);
    const limiter = container.resolve<RateLimiter>(TOKENS.utils.RateLimiter);

    const registerLimit = limiter.limit({ name: "register", windowSeconds: 3600, max: 10 });
    const loginLimit = limiter.limit({ name: "login", windowSeconds: 900, max: 30 });
    const otpLimit = limiter.limit({ name: "otp", windowSeconds: 900, max: 5, identity: byIpAndEmail });
    const codeLimit = limiter.limit({ name: "verify-code", windowSeconds: 900, max: 20 });
    const refreshLimit = limiter.limit({ name: "refresh", windowSeconds: 900, max: 60 });

    router.post("/register", registerLimit, validate({ body: registerSchema }), authController.register);
    router.post("/verify-account", codeLimit, validate({ body: verifyAccountSchema }), authController.verifyAccount);
    router.post("/resend-verification", otpLimit, validate({ body: emailOnlySchema }), authController.resendVerification);

    router.post("/login", loginLimit, validate({ body: loginSchema }), authController.login);
    router.post("/google", loginLimit, validate({ body: googleLoginSchema }), authController.loginWithGoogle);

    router.post("/refresh-token", refreshLimit, validate({ body: refreshTokenSchema }), authController.refreshToken);
    router.post("/logout", authGuard, authController.logout);
    router.post("/logout-all", authGuard, authController.logoutAll);
    router.get("/sessions", authGuard, authController.listSessions);
    router.delete("/sessions/:sessionId", authGuard, validate({ params: sessionParamsSchema }), authController.revokeSession);

    router.post("/forgot-password", otpLimit, validate({ body: emailOnlySchema }), authController.forgotPassword);
    router.post("/reset-password", codeLimit, validate({ body: resetPasswordSchema }), authController.resetPassword);

    return router;
}
