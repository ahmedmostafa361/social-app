import { z } from "zod";
import { AppError } from "../errors/app.error.js";
import { decodeCursor } from "../utils/cursor.js";

const issuePath = (path: readonly PropertyKey[]): string => path.map(String).join(".");

export const zodToAppError = (error: z.ZodError): AppError => {
    const issues = error.issues.map((issue) => ({ path: issuePath(issue.path), message: issue.message }));
    const message = issues.map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message));
    return new AppError(message.join(", "), 400, { code: "VALIDATION_ERROR", details: { issues } });
};

export const objectIdSchema = (label = "id") =>
    z.string().trim().regex(/^[0-9a-fA-F]{24}$/, `Invalid ${label}`);

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email("Invalid email address"));

export const passwordSchema = z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(64, "Password must be at most 64 characters")
    .regex(/[a-z]/, "Password must contain a lowercase letter")
    .regex(/[A-Z]/, "Password must contain an uppercase letter")
    .regex(/[0-9]/, "Password must contain a number");

export const otpCodeSchema = z.string().trim().regex(/^\d{6}$/, "Code must be 6 digits");

export const userNameSchema = z
    .string()
    .trim()
    .toLowerCase()
    .min(3, "Username must be at least 3 characters")
    .max(30, "Username must be at most 30 characters")
    .regex(/^[a-z0-9._]+$/, "Username can only contain letters, numbers, dots and underscores");

export const phoneNumberSchema = z
    .string()
    .trim()
    .regex(/^\+?[0-9]{8,15}$/, "Invalid phone number");

export const MAX_PAGE_LIMIT = 50;

export const paginationSchema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(20),
});

export const fcmTokenSchema = z.string().trim().min(20, "Invalid device token").max(4096, "Invalid device token");

export const cursorPaginationSchema = z.object({
    cursor: z
        .string()
        .trim()
        .min(1, "Invalid cursor")
        .max(256, "Invalid cursor")
        .transform((value, ctx) => {
            const decoded = decodeCursor(value);
            if (!decoded) {
                ctx.addIssue({ code: "custom", message: "Invalid cursor" });
                return z.NEVER;
            }
            return decoded;
        })
        .optional(),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(20),
});
