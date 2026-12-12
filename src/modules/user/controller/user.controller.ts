import type { Request, Response } from "express";
import { inject, injectable } from "tsyringe";
import { cacheVersion } from "../../../lib/cache/response-cache.js";
import { TOKENS } from "../../../lib/di/tokens.js";
import { currentUser } from "../../../lib/middleware/auth.guard.js";
import { uploadedFiles } from "../../../lib/media/multer.js";
import { input } from "../../../lib/validation/validate.middleware.js";
import {
    changePasswordSchema,
    deviceTokenSchema,
    paginationSchema,
    profilePictureUploadUrlSchema,
    searchUsersSchema,
    suggestionsSchema,
    updateProfileSchema,
    updateSettingsSchema,
    uploadKeySchema,
    userIdParamsSchema,
    userNameParamsSchema,
} from "../dto/user.dto.js";
import { RelationshipStatus } from "../enum/enum.js";
import type { DeviceService } from "../service/device.service.js";
import type { FollowService } from "../service/follow.service.js";
import type { ProfilePictureService } from "../service/profile-picture.service.js";
import type { UserService } from "../service/user.service.js";

@injectable()
export class UserController {
    constructor(
        @inject(TOKENS.services.User) private readonly users: UserService,
        @inject(TOKENS.services.Follow) private readonly follows: FollowService,
        @inject(TOKENS.services.ProfilePicture) private readonly profilePictures: ProfilePictureService,
        @inject(TOKENS.services.Device) private readonly devices: DeviceService
    ) {}

    userCacheScope = (req: Request): string[] => [cacheVersion.user(input(req, "params", userIdParamsSchema).userId)];

    viewerCacheScope = (): string[] => [];

    getMe = async (req: Request, res: Response): Promise<void> => {
        const user = await this.users.getMe(currentUser(req).userId);
        res.status(200).json({ message: "Your profile", success: true, data: user });
    };

    updateMe = async (req: Request, res: Response): Promise<void> => {
        const data = input(req, "body", updateProfileSchema);
        const user = await this.users.updateProfile(currentUser(req).userId, data);
        res.status(200).json({ message: "Profile updated", success: true, data: user });
    };

    getSettings = async (req: Request, res: Response): Promise<void> => {
        const settings = await this.users.getSettings(currentUser(req).userId);
        res.status(200).json({ message: "Your settings", success: true, data: settings });
    };

    updateSettings = async (req: Request, res: Response): Promise<void> => {
        const data = input(req, "body", updateSettingsSchema);
        const settings = await this.users.updateSettings(currentUser(req).userId, data);
        res.status(200).json({ message: "Settings updated", success: true, data: settings });
    };

    changePassword = async (req: Request, res: Response): Promise<void> => {
        const { userId, sessionId } = currentUser(req);
        const data = input(req, "body", changePasswordSchema);
        const result = await this.users.changePassword(userId, sessionId, data);
        res.status(200).json({
            message: "Password changed. You were logged out of your other devices",
            success: true,
            data: result,
        });
    };

    uploadProfilePicture = async (req: Request, res: Response): Promise<void> => {
        const data = await this.profilePictures.upload(currentUser(req).userId, uploadedFiles(req)[0]);
        res.status(200).json({ message: "Profile picture updated", success: true, data });
    };

    profilePictureUploadUrl = async (req: Request, res: Response): Promise<void> => {
        const body = input(req, "body", profilePictureUploadUrlSchema);
        const data = await this.profilePictures.createUploadUrl(currentUser(req).userId, body);
        res.status(201).json({
            message: "Upload the image with a PUT request to uploadUrl, then confirm it",
            success: true,
            data,
        });
    };

    confirmProfilePicture = async (req: Request, res: Response): Promise<void> => {
        const { key } = input(req, "body", uploadKeySchema);
        const data = await this.profilePictures.confirm(currentUser(req).userId, key);
        res.status(200).json({ message: "Profile picture updated", success: true, data });
    };

    removeProfilePicture = async (req: Request, res: Response): Promise<void> => {
        const data = await this.profilePictures.remove(currentUser(req).userId);
        res.status(200).json({ message: "Profile picture removed", success: true, data });
    };

    profilePictureWebhook = async (req: Request, res: Response): Promise<void> => {
        const { key } = input(req, "body", uploadKeySchema);
        const data = await this.profilePictures.handleUploadEvent(key);
        res.status(200).json({ message: data.applied ? "Profile picture updated" : "Ignored", success: true, data });
    };

    registerDevice = async (req: Request, res: Response): Promise<void> => {
        const { token } = input(req, "body", deviceTokenSchema);
        const { userId, sessionId } = currentUser(req);
        await this.devices.attach(userId, sessionId, token);
        res.status(200).json({ message: "Device registered for notifications", success: true });
    };

    removeDevice = async (req: Request, res: Response): Promise<void> => {
        const { token } = input(req, "body", deviceTokenSchema);
        await this.devices.detach(currentUser(req).userId, token);
        res.status(200).json({ message: "Device removed", success: true });
    };

    search = async (req: Request, res: Response): Promise<void> => {
        const { q, page, limit } = input(req, "query", searchUsersSchema);
        const { users, pagination } = await this.users.search(q, req.user?.userId, page, limit);
        res.status(200).json({ message: "Search results", success: true, data: users, pagination });
    };

    suggestions = async (req: Request, res: Response): Promise<void> => {
        const { limit } = input(req, "query", suggestionsSchema);
        const data = await this.users.suggestions(currentUser(req).userId, limit);
        res.status(200).json({ message: "Suggested users", success: true, data });
    };

    getProfileByUserName = async (req: Request, res: Response): Promise<void> => {
        const { userName } = input(req, "params", userNameParamsSchema);
        const profile = await this.users.getProfileByUserName(req.user?.userId, userName);
        res.status(200).json({ message: "User profile", success: true, data: profile });
    };

    getProfileById = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        const profile = await this.users.getProfileById(req.user?.userId, userId);
        res.status(200).json({ message: "User profile", success: true, data: profile });
    };

    follow = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        const data = await this.follows.follow(currentUser(req).userId, userId);
        const requested = data.relationship === RelationshipStatus.REQUESTED;
        res.status(requested ? 202 : 201).json({
            message: requested ? "Follow request sent" : "You are now following this user",
            success: true,
            data,
        });
    };

    unfollow = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        const { wasRequest } = await this.follows.unfollow(currentUser(req).userId, userId);
        res.status(200).json({
            message: wasRequest ? "Follow request cancelled" : "Unfollowed",
            success: true,
            data: { relationship: RelationshipStatus.NONE },
        });
    };

    removeFollower = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        await this.follows.removeFollower(currentUser(req).userId, userId);
        res.status(200).json({ message: "Follower removed", success: true });
    };

    followers = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        const { page, limit } = input(req, "query", paginationSchema);
        const { items, pagination } = await this.follows.listFollowers(req.user?.userId, userId, page, limit);
        res.status(200).json({ message: "Followers", success: true, data: items, pagination });
    };

    following = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        const { page, limit } = input(req, "query", paginationSchema);
        const { items, pagination } = await this.follows.listFollowing(req.user?.userId, userId, page, limit);
        res.status(200).json({ message: "Following", success: true, data: items, pagination });
    };

    myFollowers = async (req: Request, res: Response): Promise<void> => {
        const { userId } = currentUser(req);
        const { page, limit } = input(req, "query", paginationSchema);
        const { items, pagination } = await this.follows.listFollowers(userId, userId, page, limit);
        res.status(200).json({ message: "Your followers", success: true, data: items, pagination });
    };

    myFollowing = async (req: Request, res: Response): Promise<void> => {
        const { userId } = currentUser(req);
        const { page, limit } = input(req, "query", paginationSchema);
        const { items, pagination } = await this.follows.listFollowing(userId, userId, page, limit);
        res.status(200).json({ message: "You follow", success: true, data: items, pagination });
    };

    incomingRequests = async (req: Request, res: Response): Promise<void> => {
        const { page, limit } = input(req, "query", paginationSchema);
        const { items, pagination } = await this.follows.listIncomingRequests(currentUser(req).userId, page, limit);
        res.status(200).json({ message: "Follow requests", success: true, data: items, pagination });
    };

    outgoingRequests = async (req: Request, res: Response): Promise<void> => {
        const { page, limit } = input(req, "query", paginationSchema);
        const { items, pagination } = await this.follows.listOutgoingRequests(currentUser(req).userId, page, limit);
        res.status(200).json({ message: "Sent follow requests", success: true, data: items, pagination });
    };

    acceptRequest = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        await this.follows.acceptRequest(currentUser(req).userId, userId);
        res.status(200).json({ message: "Follow request accepted", success: true });
    };

    declineRequest = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        await this.follows.declineRequest(currentUser(req).userId, userId);
        res.status(200).json({ message: "Follow request declined", success: true });
    };
}
