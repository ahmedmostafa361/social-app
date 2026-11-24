import type { NextFunction, Request, Response } from "express";
import { env } from "../config/env.js";
import { AppError } from "../errors/app.error.js";
import { safeEqual } from "../../pkg/utils/hash.js";

export const WEBHOOK_SECRET_HEADER = "x-webhook-secret";

export function uploadWebhookGuard(req: Request, res: Response, next: NextFunction): void {
    const secret = env.uploadWebhookSecret;
    if (!secret) {
        res.status(404).json({
            message: `Route ${req.method} ${req.originalUrl} not found`,
            success: false,
            code: "ROUTE_NOT_FOUND",
        });
        return;
    }

    const provided = req.headers[WEBHOOK_SECRET_HEADER];
    if (typeof provided !== "string" || !safeEqual(provided, secret)) {
        next(new AppError("Invalid webhook signature", 401, { code: "INVALID_WEBHOOK_SECRET" }));
        return;
    }

    next();
}
