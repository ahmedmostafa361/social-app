import {
    DeleteObjectCommand,
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
    S3Client,
    S3ServiceException,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { ICloudProvider, StoredObjectInfo, UploadObjectInput, UploadUrlInput } from "./cloud.interface.js";

export interface S3CloudConfig {
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    endpoint?: string | undefined;
}

const DELETE_BATCH_SIZE = 1000;

const isNotFound = (error: unknown): boolean =>
    error instanceof S3ServiceException &&
    (error.name === "NotFound" || error.name === "NoSuchKey" || error.$metadata.httpStatusCode === 404);

export class S3CloudProvider implements ICloudProvider {
    private readonly client: S3Client;
    private readonly bucket: string;

    constructor(config: S3CloudConfig) {
        this.bucket = config.bucket;
        this.client = new S3Client({
            region: config.region,
            credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
            requestChecksumCalculation: "WHEN_REQUIRED",
            responseChecksumValidation: "WHEN_REQUIRED",
            ...(config.endpoint ? { endpoint: config.endpoint, forcePathStyle: true } : {}),
        });
    }

    async upload({ key, body, contentType, contentLength, cacheControl }: UploadObjectInput): Promise<void> {
        await this.client.send(
            new PutObjectCommand({
                Bucket: this.bucket,
                Key: key,
                Body: body,
                ContentType: contentType,
                ContentLength: contentLength,
                CacheControl: cacheControl,
            })
        );
    }

    async createUploadUrl({ key, contentType, contentLength, expiresInSeconds }: UploadUrlInput): Promise<string> {
        const command = new PutObjectCommand({
            Bucket: this.bucket,
            Key: key,
            ContentType: contentType,
            ContentLength: contentLength,
        });
        return getSignedUrl(this.client, command, {
            expiresIn: expiresInSeconds,
            signableHeaders: new Set(["content-type", "content-length"]),
        });
    }

    async createDownloadUrl(key: string, expiresInSeconds: number, signingDate?: Date): Promise<string> {
        const command = new GetObjectCommand({ Bucket: this.bucket, Key: key });
        return getSignedUrl(this.client, command, {
            expiresIn: expiresInSeconds,
            ...(signingDate ? { signingDate } : {}),
        });
    }

    async getObjectInfo(key: string): Promise<StoredObjectInfo | null> {
        try {
            const result = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
            return { key, size: result.ContentLength ?? 0, contentType: result.ContentType };
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    async readBytes(key: string, length: number): Promise<Buffer> {
        const result = await this.client.send(
            new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=0-${length - 1}` })
        );
        if (!result.Body) return Buffer.alloc(0);
        return Buffer.from(await result.Body.transformToByteArray());
    }

    async delete(key: string): Promise<void> {
        await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    }

    async deleteMany(keys: string[]): Promise<void> {
        const unique = [...new Set(keys.filter(Boolean))];
        for (let start = 0; start < unique.length; start += DELETE_BATCH_SIZE) {
            const batch = unique.slice(start, start + DELETE_BATCH_SIZE);
            await this.client.send(
                new DeleteObjectsCommand({
                    Bucket: this.bucket,
                    Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
                })
            );
        }
    }
}
