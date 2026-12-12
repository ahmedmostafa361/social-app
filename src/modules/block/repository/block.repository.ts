import { Types, type ClientSession } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { skipFor } from "../../../lib/utils/pagination.js";
import { Block, type IBlock } from "../model/block.model.js";

type Id = Types.ObjectId | string;

export interface BlockRow {
    blockedId: Types.ObjectId;
    createdAt: Date;
}

@injectable()
export class BlockRepository extends AbstractRepository<IBlock> {
    constructor() {
        super(Block);
    }

    async insert(blockerId: Id, blockedId: Id, session?: ClientSession) {
        return this.create(
            { blockerId: new Types.ObjectId(String(blockerId)), blockedId: new Types.ObjectId(String(blockedId)) },
            session
        );
    }

    async isBlockedBy(blockerId: Id, blockedId: Id): Promise<boolean> {
        return this.exists({ blockerId, blockedId });
    }

    async remove(blockerId: Id, blockedId: Id): Promise<boolean> {
        return Boolean(await this.deleteOne({ blockerId, blockedId }));
    }

    async listByBlocker(blockerId: Id, page: number, limit: number): Promise<{ rows: BlockRow[]; total: number }> {
        const [rows, total] = await Promise.all([
            this.model
                .find({ blockerId })
                .select("blockedId createdAt")
                .sort({ createdAt: -1, _id: -1 })
                .skip(skipFor(page, limit))
                .limit(limit)
                .lean<BlockRow[]>(),
            this.model.countDocuments({ blockerId }),
        ]);
        return { rows, total };
    }

    async existsBetween(first: Id, second: Id): Promise<boolean> {
        return this.exists({
            $or: [
                { blockerId: first, blockedId: second },
                { blockerId: second, blockedId: first },
            ],
        });
    }

    async findBetween(first: Id, second: Id): Promise<{ blockedByFirst: boolean; blockedBySecond: boolean }> {
        const rows = await this.model
            .find({
                $or: [
                    { blockerId: first, blockedId: second },
                    { blockerId: second, blockedId: first },
                ],
            })
            .select("blockerId")
            .lean<Pick<IBlock, "blockerId">[]>();
        const firstId = String(first);
        return {
            blockedByFirst: rows.some((row) => String(row.blockerId) === firstId),
            blockedBySecond: rows.some((row) => String(row.blockerId) !== firstId),
        };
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
