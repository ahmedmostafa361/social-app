import crypto from "node:crypto";
import type { ICloudProvider } from "../../pkg/cloud/cloud.interface.js";
import { S3CloudProvider } from "../../pkg/cloud/s3.cloud.js";
import { logger } from "../../pkg/logger/logger.js";
import { env } from "../config/env.js";
import { runInBackground } from "../utils/background.js";

export const cloudProvider: ICloudProvider = new S3CloudProvider({
    region: env.s3.region,
    bucket: env.s3.bucket,
    accessKeyId: env.s3.accessKeyId,
    secretAccessKey: env.s3.secretAccessKey,
    endpoint: env.s3.endpoint,
});

export type MediaFolder = "profile" | "posts" | "comments";

const DOWNLOAD_URL_TTL_SECONDS = 2 * 60 * 60;
const SIGNING_WINDOW_MS = 60 * 60 * 1000;

export const userFolder = (userId: string, folder: MediaFolder): string =>
    `${env.s3.keyPrefix}/users/${userId}/${folder}/`;

export const buildObjectKey = (userId: string, folder: MediaFolder, extension: string): string =>
    `${userFolder(userId, folder)}${crypto.randomUUID()}.${extension}`;

export const isKeyInFolder = (key: string, userId: string, folder: MediaFolder): boolean => {
    const prefix = userFolder(userId, folder);
    return key.startsWith(prefix) && /^[0-9a-f-]{36}\.[a-z0-9]{2,5}$/.test(key.slice(prefix.length));
};

export const fileUrl = async (key: string | null | undefined): Promise<string | null> => {
    if (!key) return null;
    const signingDate = new Date(Math.floor(Date.now() / SIGNING_WINDOW_MS) * SIGNING_WINDOW_MS);
    try {
        return await cloudProvider.createDownloadUrl(key, DOWNLOAD_URL_TTL_SECONDS, signingDate);
    } catch (error) {
        logger.warn("Failed to sign file url", { key, error: error instanceof Error ? error.message : String(error) });
        return null;
    }
};

export const deleteFilesInBackground = (keys: (string | null | undefined)[]): void => {
    const valid = keys.filter((key): key is string => Boolean(key));
    if (valid.length === 0) return;
    runInBackground(() => cloudProvider.deleteMany(valid));
};
