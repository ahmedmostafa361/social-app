import type { Types } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { Block, type IBlock } from "../model/block.model.js";

type Id = Types.ObjectId | string;

@injectable()
export class BlockRepository extends AbstractRepository<IBlock> {
    constructor() {
        super(Block);
    }

    async existsBetween(first: Id, second: Id): Promise<boolean> {
        return this.exists({
            $or: [
                { blockerId: first, blockedId: second },
                { blockerId: second, blockedId: first },
            ],
        });
    }

    async findRelatedIds(userId: Id): Promise<Types.ObjectId[]> {
        const rows = await this.model
            .find({ $or: [{ blockerId: userId }, { blockedId: userId }] })
            .select("blockerId blockedId")
            .lean<Pick<IBlock, "blockerId" | "blockedId">[]>();
        const id = String(userId);
        const others = new Map<string, Types.ObjectId>();
        for (const row of rows) {
            const other = String(row.blockerId) === id ? row.blockedId : row.blockerId;
            others.set(String(other), other);
        }
        return [...others.values()];
    }
}
