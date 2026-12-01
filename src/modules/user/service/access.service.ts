import type { Types } from "mongoose";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import type { BlockRepository } from "../../block/repository/block.repository.js";

type Id = Types.ObjectId | string;

@injectable()
export class AccessService {
    constructor(@inject(TOKENS.repositories.Block) private readonly blocks: BlockRepository) {}

    async isBlockedEitherWay(first: Id, second: Id): Promise<boolean> {
        return this.blocks.existsBetween(first, second);
    }

    async blockedIdsFor(userId: Id): Promise<Types.ObjectId[]> {
        return this.blocks.findRelatedIds(userId);
    }
}
