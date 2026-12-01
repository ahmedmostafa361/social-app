import crypto from "node:crypto";
import fs from "node:fs";
import { inject, injectable } from "tsyringe";
import type { ICloudProvider } from "../../pkg/cloud/cloud.interface.js";
import { logger } from "../../pkg/logger/logger.js";
import { env } from "../config/env.js";
import { TOKENS } from "../di/tokens.js";
import { AppError } from "../errors/app.error.js";
import type { BackgroundRunner } from "../utils/background.js";
import { detectFormat, SIGNATURE_BYTES, type MediaKind } from "./file-type.js";
import { assertValidFormat, type AttachmentView, type IAttachment, type NewAttachment } from "./media.js";

export type MediaFolder = "profile" | "posts" | "comments";

const DOWNLOAD_URL_TTL_SECONDS = 2 * 60 * 60;
const SIGNING_WINDOW_MS = 60 * 60 * 1000;

const readSignature = async (filePath: string): Promise<Buffer> => {
    const handle = await fs.promises.open(filePath, "r");
    try {
        const buffer = Buffer.alloc(SIGNATURE_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, SIGNATURE_BYTES, 0);
        return buffer.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
};

@injectable()
export class MediaService {
    constructor(
        @inject(TOKENS.providers.Cloud) private readonly cloud: ICloudProvider,
        @inject(TOKENS.utils.Background) private readonly background: BackgroundRunner
    ) {}

    userFolder(userId: string, folder: MediaFolder): string {
        return `${env.s3.keyPrefix}/users/${userId}/${folder}/`;
    }

    buildObjectKey(userId: string, folder: MediaFolder, extension: string): string {
        return `${this.userFolder(userId, folder)}${crypto.randomUUID()}.${extension}`;
    }

    isKeyInFolder(key: string, userId: string, folder: MediaFolder): boolean {
        const prefix = this.userFolder(userId, folder);
        return key.startsWith(prefix) && /^[0-9a-f-]{36}\.[a-z0-9]{2,5}$/.test(key.slice(prefix.length));
    }

    async fileUrl(key: string | null | undefined): Promise<string | null> {
        if (!key) return null;
        const signingDate = new Date(Math.floor(Date.now() / SIGNING_WINDOW_MS) * SIGNING_WINDOW_MS);
        try {
            return await this.cloud.createDownloadUrl(key, DOWNLOAD_URL_TTL_SECONDS, signingDate);
        } catch (error) {
            logger.warn("Failed to sign file url", {
                key,
                error: error instanceof Error ? error.message : String(error),
            });
            return null;
        }
    }

    deleteFilesInBackground(keys: (string | null | undefined)[]): void {
        const valid = keys.filter((key): key is string => Boolean(key));
        if (valid.length === 0) return;
        this.background.run(() => this.cloud.deleteMany(valid));
    }

    async toAttachmentView(attachment: IAttachment): Promise<AttachmentView> {
        return {
            _id: attachment._id,
            url: await this.fileUrl(attachment.key),
            type: attachment.type,
            mimeType: attachment.mimeType,
            size: attachment.size,
        };
    }

    toAttachmentViews(attachments: IAttachment[] = []): Promise<AttachmentView[]> {
        return Promise.all(attachments.map((attachment) => this.toAttachmentView(attachment)));
    }

    async storeFiles(
        files: Express.Multer.File[],
        options: { userId: string; folder: MediaFolder; kinds: readonly MediaKind[] }
    ): Promise<NewAttachment[]> {
        if (files.length === 0) return [];

        const prepared = await Promise.all(
            files.map(async (file) => {
                const format = assertValidFormat(
                    detectFormat(await readSignature(file.path)),
                    options.kinds,
                    file.size,
                    file.originalname
                );
                return {
                    file,
                    format,
                    key: this.buildObjectKey(options.userId, options.folder, format.extension),
                };
            })
        );

        const results = await Promise.allSettled(
            prepared.map(({ file, format, key }) =>
                this.cloud.upload({
                    key,
                    body: fs.createReadStream(file.path),
                    contentType: format.mimeType,
                    contentLength: file.size,
                    cacheControl: "private, max-age=31536000, immutable",
                })
            )
        );

        const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (failed) {
            logger.error("File upload failed", {
                error: failed.reason instanceof Error ? failed.reason.message : String(failed.reason),
            });
            const uploaded = prepared
                .filter((_, index) => results[index]?.status === "fulfilled")
                .map((item) => item.key);
            if (uploaded.length) await this.cloud.deleteMany(uploaded).catch(() => undefined);
            throw new AppError("We couldn't upload your files right now. Please try again", 503, {
                code: "UPLOAD_FAILED",
            });
        }

        return prepared.map(({ file, format, key }) => ({
            key,
            type: format.kind,
            mimeType: format.mimeType,
            size: file.size,
        }));
    }
}
