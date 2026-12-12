import type { Request, Response } from "express";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import { currentUser } from "../../../lib/middleware/auth.guard.js";
import { input } from "../../../lib/validation/validate.middleware.js";
import { paginationSchema, userIdParamsSchema } from "../dto/block.dto.js";
import type { BlockService } from "../service/block.service.js";

@injectable()
export class BlockController {
    constructor(@inject(TOKENS.services.Block) private readonly blocks: BlockService) {}

    block = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        const { blockedAt } = await this.blocks.block(currentUser(req).userId, userId);
        res.status(201).json({ message: "User blocked", success: true, data: { userId, blockedAt } });
    };

    unblock = async (req: Request, res: Response): Promise<void> => {
        const { userId } = input(req, "params", userIdParamsSchema);
        await this.blocks.unblock(currentUser(req).userId, userId);
        res.status(200).json({ message: "User unblocked", success: true });
    };

    list = async (req: Request, res: Response): Promise<void> => {
        const { page, limit } = input(req, "query", paginationSchema);
        const { items, pagination } = await this.blocks.list(currentUser(req).userId, page, limit);
        res.status(200).json({ message: "Blocked users", success: true, data: items, pagination });
    };
}
