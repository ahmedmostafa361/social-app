import type { Request, Response } from "express";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import { currentUser } from "../../../lib/middleware/auth.guard.js";
import { input } from "../../../lib/validation/validate.middleware.js";
import { paginationSchema, userIdParamsSchema } from "../dto/friend.dto.js";
import { FriendshipStatus } from "../enum/enum.js";
import type { FriendService } from "../service/friend.service.js";

@injectable()
export class FriendController {
    constructor(@inject(TOKENS.services.Friend) private readonly friends: FriendService) {}

    sendRequest = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        const { status, created } = await this.friends.sendRequest(currentUser(req).userId, userId);
        res.status(created ? 201 : 200).json({
            message: created ? "Friend request sent" : "You are now friends",
            success: true,
            data: { status },
        });
    };

    acceptRequest = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        await this.friends.acceptRequest(currentUser(req).userId, userId);
        res.status(200).json({
            message: "Friend request accepted",
            success: true,
            data: { status: FriendshipStatus.FRIENDS },
        });
    };

    declineRequest = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        await this.friends.declineRequest(currentUser(req).userId, userId);
        res.status(200).json({ message: "Friend request declined", success: true });
    };

    cancelRequest = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        await this.friends.cancelRequest(currentUser(req).userId, userId);
        res.status(200).json({ message: "Friend request cancelled", success: true });
    };

    incoming = async (req: Request, res: Response): Promise<void> => {
        const { page, limit } = input(req, "query", paginationSchema);
        const { items, pagination } = await this.friends.listIncoming(currentUser(req).userId, page, limit);
        res.status(200).json({ message: "Incoming friend requests", success: true, data: items, pagination });
    };

    outgoing = async (req: Request, res: Response): Promise<void> => {
        const { page, limit } = input(req, "query", paginationSchema);
        const { items, pagination } = await this.friends.listOutgoing(currentUser(req).userId, page, limit);
        res.status(200).json({ message: "Outgoing friend requests", success: true, data: items, pagination });
    };

    listMine = async (req: Request, res: Response): Promise<void> => {
        const { page, limit } = input(req, "query", paginationSchema);
        const { items, pagination } = await this.friends.listMine(currentUser(req).userId, page, limit);
        res.status(200).json({ message: "Your friends", success: true, data: items, pagination });
    };

    unfriend = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        await this.friends.unfriend(currentUser(req).userId, userId);
        res.status(200).json({ message: "Friend removed", success: true });
    };

    listOf = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        const { page, limit } = input(req, "query", paginationSchema);
        const { items, pagination } = await this.friends.listOf(req.user?.userId, userId, page, limit);
        res.status(200).json({ message: "Friends", success: true, data: items, pagination });
    };

    friendship = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        const data = await this.friends.getStatus(currentUser(req).userId, userId);
        res.status(200).json({ message: "Friendship status", success: true, data });
    };

    mutualFriends = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        const data = await this.friends.mutualCount(currentUser(req).userId, userId);
        res.status(200).json({ message: "Mutual friends", success: true, data });
    };
}
