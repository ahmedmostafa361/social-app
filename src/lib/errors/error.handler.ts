import type { NextFunction, Request, Response } from "express";
import { MulterError } from "multer";
import { ZodError } from "zod";
import { env } from "../config/env.js";
import { logger } from "../../pkg/logger/logger.js";
import { zodToAppError } from "../validation/validation.js";
import { AppError } from "./app.error.js";

interface MongoLikeError {
    name?: string;
    code?: number | string;
    type?: string;
    path?: string;
    keyValue?: Record<string, unknown>;
    keyPattern?: Record<string, unknown>;
    errors?: Record<string, { message: string }>;
    message?: string;
    stack?: string;
}

export function normalizeError(error: unknown): AppError | null {
    if (error instanceof AppError) return error;
    if (error instanceof ZodError) return zodToAppError(error);
    if (error instanceof MulterError) {
        if (error.code === "LIMIT_FILE_SIZE") return new AppError("File is too large", 413, { code: "FILE_TOO_LARGE" });
        return new AppError(error.message, 400, { code: "INVALID_UPLOAD" });
    }
    if (typeof error !== "object" || error === null) return null;

    const err = error as MongoLikeError;

    if (err.code === 11000) {
        const field = Object.keys(err.keyValue ?? err.keyPattern ?? {})[0] ?? "value";
        return new AppError(`This ${field} is already in use`, 409, { code: "DUPLICATE_KEY" });
    }

    if (err.name === "CastError" || err.name === "BSONError") {
        return new AppError(`Invalid ${err.path ?? "value"}`, 400, { code: "INVALID_ID" });
    }

    if (err.name === "ValidationError" && err.errors) {
        const messages = Object.values(err.errors).map((item) => item.message);
        const fields = Object.fromEntries(Object.entries(err.errors).map(([path, item]) => [path, item.message]));
        return new AppError(messages.join(", "), 400, { code: "VALIDATION_ERROR", details: { fields } });
    }

    if (err.name === "TokenExpiredError") {
        return new AppError("Access token expired", 401, { code: "TOKEN_EXPIRED" });
    }

    if (err.name === "JsonWebTokenError" || err.name === "NotBeforeError") {
        return new AppError("Invalid access token", 401, { code: "INVALID_TOKEN" });
    }

    if (err.type === "entity.parse.failed") {
        return new AppError("Request body is not valid JSON", 400, { code: "INVALID_JSON" });
    }

    if (err.type === "entity.too.large") {
        return new AppError("Request body is too large", 413, { code: "PAYLOAD_TOO_LARGE" });
    }

    return null;
}

export function globalErrorHandler(error: unknown, req: Request, res: Response, next: NextFunction): void {
    if (res.headersSent) {
        next(error);
        return;
    }

    const appError = normalizeError(error);
    const stack = error instanceof Error ? error.stack : undefined;
    const message = error instanceof Error ? error.message : String(error);

    if (!appError || appError.statusCode >= 500) {
        logger.error(message, { stack, correlationId: req.correlationId, path: req.originalUrl });
    } else {
        logger.warn(appError.message, {
            statusCode: appError.statusCode,
            correlationId: req.correlationId,
            path: req.originalUrl,
        });
    }

    if (!appError) {
        res.status(500).json({
            message: "Something went wrong",
            success: false,
            code: "INTERNAL_ERROR",
            correlationId: req.correlationId,
            ...(env.isProduction ? {} : { stack }),
        });
        return;
    }

    const retryAfter = appError.details?.["retryAfterSeconds"];
    if (typeof retryAfter === "number") {
        res.setHeader("Retry-After", String(retryAfter));
    }

    res.status(appError.statusCode).json({
        message: appError.message,
        success: false,
        ...(appError.code ? { code: appError.code } : {}),
        ...(appError.details ? { details: appError.details } : {}),
        correlationId: req.correlationId,
    });
}

export function notFoundHandler(req: Request, res: Response): void {
    res.status(404).json({
        message: `Route ${req.method} ${req.originalUrl} not found`,
        success: false,
        code: "ROUTE_NOT_FOUND",
        correlationId: req.correlationId,
    });
}
