import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import multer, { MulterError } from "multer";
import { removeFiles } from "../../pkg/utils/files.js";
import { AppError } from "../errors/app.error.js";
import { findFormat, MAX_FILE_SIZE, MEDIA_FORMATS, type MediaKind } from "./file-type.js";

interface UploadOptions {
    field: string;
    maxCount: number;
    kinds: readonly MediaKind[];
}

const UPLOAD_DIR = path.join(os.tmpdir(), "social-app-uploads");

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, UPLOAD_DIR),
    filename: (_req, _file, callback) => callback(null, crypto.randomUUID()),
});

const allowedTypesText = (kinds: readonly MediaKind[]): string =>
    MEDIA_FORMATS.filter((format) => kinds.includes(format.kind))
        .map((format) => format.extension)
        .join(", ");

const toAppError = (error: unknown, options: UploadOptions): unknown => {
    if (!(error instanceof MulterError)) return error;

    switch (error.code) {
        case "LIMIT_FILE_SIZE":
            return new AppError("File is too large", 413, {
                code: "FILE_TOO_LARGE",
                details: { maxBytes: Math.max(...options.kinds.map((kind) => MAX_FILE_SIZE[kind])) },
            });
        case "LIMIT_FILE_COUNT":
        case "LIMIT_UNEXPECTED_FILE":
            return new AppError(`Send up to ${options.maxCount} file(s) in the "${options.field}" field`, 400, {
                code: "INVALID_FILE_FIELD",
            });
        default:
            return new AppError(error.message, 400, { code: "INVALID_UPLOAD" });
    }
};

export const uploadFiles = (options: UploadOptions): RequestHandler => {
    const handler = multer({
        storage,
        limits: {
            fileSize: Math.max(...options.kinds.map((kind) => MAX_FILE_SIZE[kind])),
            files: options.maxCount,
            fields: 20,
            fieldSize: 16 * 1024,
        },
        fileFilter: (_req, file, callback) => {
            if (findFormat(file.mimetype, options.kinds)) {
                callback(null, true);
                return;
            }
            callback(
                new AppError(`Unsupported file type. Allowed: ${allowedTypesText(options.kinds)}`, 415, {
                    code: "UNSUPPORTED_FILE_TYPE",
                })
            );
        },
    }).array(options.field, options.maxCount);

    return (req: Request, res: Response, next: NextFunction): void => {
        res.once("close", () => {
            void removeFiles(uploadedFiles(req).map((file) => file.path));
        });

        handler(req, res, (error?: unknown) => {
            if (error) {
                void removeFiles(uploadedFiles(req).map((file) => file.path));
                next(toAppError(error, options));
                return;
            }
            next();
        });
    };
};

export const uploadedFiles = (req: Request): Express.Multer.File[] => (Array.isArray(req.files) ? req.files : []);
