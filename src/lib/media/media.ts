import fs from "node:fs";
import { Schema, type Types } from "mongoose";
import { logger } from "../../pkg/logger/logger.js";
import { buildObjectKey, cloudProvider, fileUrl, type MediaFolder } from "../cloud/init.js";
import { AppError } from "../errors/app.error.js";
import { detectFormat, MAX_FILE_SIZE, SIGNATURE_BYTES, type MediaFormat, type MediaKind } from "./file-type.js";

export interface IAttachment {
    _id: Types.ObjectId;
    key: string;
    type: MediaKind;
    mimeType: string;
    size: number;
}

export type NewAttachment = Omit<IAttachment, "_id">;

export interface AttachmentView {
    _id: Types.ObjectId;
    url: string | null;
    type: MediaKind;
    mimeType: string;
    size: number;
}

export const attachmentSchema = new Schema<IAttachment>({
    key: { type: String, required: true },
    type: { type: String, enum: ["image", "video"], required: true },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true, min: 0 },
});

export const toAttachmentView = async (attachment: IAttachment): Promise<AttachmentView> => ({
    _id: attachment._id,
    url: await fileUrl(attachment.key),
    type: attachment.type,
    mimeType: attachment.mimeType,
    size: attachment.size,
});

export const toAttachmentViews = (attachments: IAttachment[] = []): Promise<AttachmentView[]> =>
    Promise.all(attachments.map(toAttachmentView));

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

const invalidFile = (name: string) =>
    new AppError(`"${name}" is not a valid image or video file`, 415, { code: "INVALID_FILE_CONTENT" });

const fileTooLarge = (name: string, kind: MediaKind) =>
    new AppError(`"${name}" is too large`, 413, { code: "FILE_TOO_LARGE", details: { maxBytes: MAX_FILE_SIZE[kind] } });

export const assertValidFormat = (
    format: MediaFormat | null,
    kinds: readonly MediaKind[],
    size: number,
    name: string
): MediaFormat => {
    if (!format || !kinds.includes(format.kind)) throw invalidFile(name);
    if (size > MAX_FILE_SIZE[format.kind]) throw fileTooLarge(name, format.kind);
    return format;
};

export const storeFiles = async (
    files: Express.Multer.File[],
    options: { userId: string; folder: MediaFolder; kinds: readonly MediaKind[] }
): Promise<NewAttachment[]> => {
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
                key: buildObjectKey(options.userId, options.folder, format.extension),
            };
        })
    );

    const results = await Promise.allSettled(
        prepared.map(({ file, format, key }) =>
            cloudProvider.upload({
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
        const uploaded = prepared.filter((_, index) => results[index]?.status === "fulfilled").map((item) => item.key);
        if (uploaded.length) await cloudProvider.deleteMany(uploaded).catch(() => undefined);
        throw new AppError("We couldn't upload your files right now. Please try again", 503, { code: "UPLOAD_FAILED" });
    }

    return prepared.map(({ file, format, key }) => ({
        key,
        type: format.kind,
        mimeType: format.mimeType,
        size: file.size,
    }));
};
