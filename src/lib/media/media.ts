import { Schema, type Types } from "mongoose";
import { AppError } from "../errors/app.error.js";
import { MAX_FILE_SIZE, type MediaFormat, type MediaKind } from "./file-type.js";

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
