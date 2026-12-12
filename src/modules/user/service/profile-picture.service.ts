import { inject, injectable } from "tsyringe";
import { cacheVersion, type ResponseCache } from "../../../lib/cache/response-cache.js";
import { env } from "../../../lib/config/env.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { AppError, badRequest, notFound } from "../../../lib/errors/app.error.js";
import { detectFormat, findFormat, SIGNATURE_BYTES } from "../../../lib/media/file-type.js";
import { assertValidFormat } from "../../../lib/media/media.js";
import type { MediaService } from "../../../lib/media/media.service.js";
import type { ICloudProvider } from "../../../pkg/cloud/cloud.interface.js";
import { escapeRegex } from "../../../pkg/utils/string.js";
import type { ProfilePictureUploadUrlDto } from "../dto/user.dto.js";
import { userNotFound } from "../errors.js";
import type { UserRepository } from "../repository/user.repository.js";

export interface ProfilePictureResult {
    profilePicture: string | null;
}

export interface UploadUrlResult {
    uploadUrl: string;
    method: "PUT";
    key: string;
    headers: Record<string, string>;
    expiresIn: number;
}

const IMAGE_ONLY = ["image"] as const;

const profileKeyPattern = new RegExp(
    `^${escapeRegex(env.s3.keyPrefix)}/users/([0-9a-f]{24})/profile/[0-9a-f-]{36}\\.[a-z0-9]{2,5}$`
);

@injectable()
export class ProfilePictureService {
    constructor(
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.providers.Cloud) private readonly cloud: ICloudProvider,
        @inject(TOKENS.utils.Media) private readonly media: MediaService,
        @inject(TOKENS.utils.ResponseCache) private readonly responseCache: ResponseCache
    ) {}

    private async replace(userId: string, key: string): Promise<ProfilePictureResult> {
        const previous = await this.users.setProfilePicture(userId, key);
        if (!previous) {
            this.media.deleteFilesInBackground([key]);
            throw userNotFound();
        }
        this.responseCache.bump(cacheVersion.user(userId));
        if (previous.profilePicture && previous.profilePicture !== key) {
            this.media.deleteFilesInBackground([previous.profilePicture]);
        }
        return { profilePicture: await this.media.fileUrl(key) };
    }

    async upload(userId: string, file: Express.Multer.File | undefined): Promise<ProfilePictureResult> {
        if (!file) throw badRequest('Send the image in the "image" field', "FILE_REQUIRED");
        const [stored] = await this.media.storeFiles([file], { userId, folder: "profile", kinds: IMAGE_ONLY });
        if (!stored) throw badRequest('Send the image in the "image" field', "FILE_REQUIRED");
        return this.replace(userId, stored.key);
    }

    async createUploadUrl(userId: string, { contentType, size }: ProfilePictureUploadUrlDto): Promise<UploadUrlResult> {
        const format = findFormat(contentType, IMAGE_ONLY);
        if (!format) throw new AppError("Unsupported image type", 415, { code: "UNSUPPORTED_FILE_TYPE" });

        const key = this.media.buildObjectKey(userId, "profile", format.extension);
        const uploadUrl = await this.cloud.createUploadUrl({
            key,
            contentType: format.mimeType,
            contentLength: size,
            expiresInSeconds: env.s3.uploadUrlExpiresSeconds,
        });

        return {
            uploadUrl,
            method: "PUT",
            key,
            headers: { "Content-Type": format.mimeType },
            expiresIn: env.s3.uploadUrlExpiresSeconds,
        };
    }

    async confirm(userId: string, key: string): Promise<ProfilePictureResult> {
        if (!this.media.isKeyInFolder(key, userId, "profile")) {
            throw badRequest("This upload key doesn't belong to your profile", "INVALID_UPLOAD_KEY");
        }

        const user = await this.users.findActiveById(userId);
        if (!user) throw userNotFound();
        if (user.profilePicture === key) return { profilePicture: await this.media.fileUrl(key) };

        const info = await this.cloud.getObjectInfo(key);
        if (!info) throw notFound("Upload the image to the upload URL first", "UPLOAD_NOT_FOUND");

        try {
            const signature = await this.cloud.readBytes(key, SIGNATURE_BYTES);
            assertValidFormat(detectFormat(signature), IMAGE_ONLY, info.size, "Uploaded file");
        } catch (error) {
            this.media.deleteFilesInBackground([key]);
            throw error;
        }

        return this.replace(userId, key);
    }

    async handleUploadEvent(key: string): Promise<{ applied: boolean; reason?: string }> {
        const userId = profileKeyPattern.exec(key)?.[1];
        if (!userId) return { applied: false, reason: "not_a_profile_picture" };

        try {
            await this.confirm(userId, key);
            return { applied: true };
        } catch (error) {
            if (error instanceof AppError && error.statusCode < 500) {
                return { applied: false, reason: error.code ?? "rejected" };
            }
            throw error;
        }
    }

    async remove(userId: string): Promise<ProfilePictureResult> {
        const previous = await this.users.setProfilePicture(userId, null);
        if (!previous) throw userNotFound();
        this.responseCache.bump(cacheVersion.user(userId));
        this.media.deleteFilesInBackground([previous.profilePicture]);
        return { profilePicture: null };
    }
}
