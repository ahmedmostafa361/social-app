import type { Readable } from "node:stream";

export interface UploadObjectInput {
    key: string;
    body: Buffer | Readable;
    contentType: string;
    contentLength: number;
    cacheControl?: string;
}

export interface UploadUrlInput {
    key: string;
    contentType: string;
    contentLength: number;
    expiresInSeconds: number;
}

export interface StoredObjectInfo {
    key: string;
    size: number;
    contentType: string | undefined;
}

export interface ICloudProvider {
    upload(input: UploadObjectInput): Promise<void>;

    createUploadUrl(input: UploadUrlInput): Promise<string>;

    createDownloadUrl(key: string, expiresInSeconds: number, signingDate?: Date): Promise<string>;

    getObjectInfo(key: string): Promise<StoredObjectInfo | null>;

    readBytes(key: string, length: number): Promise<Buffer>;

    delete(key: string): Promise<void>;

    deleteMany(keys: string[]): Promise<void>;
}
