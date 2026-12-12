import { Types, type ClientSession } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { cursorFilter, type Cursor } from "../../../lib/utils/cursor.js";
import { pairKeyOf } from "../../../lib/utils/pair-key.js";
import { Message, type IMessage } from "../model/message.model.js";

type Id = Types.ObjectId | string;

export interface MessageRow extends IMessage {
    _id: Types.ObjectId;
}

const toObjectId = (id: Id): Types.ObjectId => (typeof id === "string" ? new Types.ObjectId(id) : id);

@injectable()
export class MessageRepository extends AbstractRepository<IMessage> {
    constructor() {
        super(Message);
    }

    async insert(
        data: { senderId: Id; receiverId: Id; content: string; clientMessageId?: string | undefined },
        session?: ClientSession
    ): Promise<MessageRow> {
        const created = await this.create(
            {
                senderId: toObjectId(data.senderId),
                receiverId: toObjectId(data.receiverId),
                pairKey: pairKeyOf(data.senderId, data.receiverId),
                content: data.content,
                ...(data.clientMessageId ? { clientMessageId: data.clientMessageId } : {}),
            },
            session
        );
        return created.toObject<MessageRow>();
    }

    async findByClientId(senderId: Id, clientMessageId: string): Promise<MessageRow | null> {
        return this.model.findOne({ senderId, clientMessageId }).lean<MessageRow>();
    }

    async listByPair(pairKey: string, cursor: Cursor | undefined, limit: number): Promise<MessageRow[]> {
        return this.model
            .find({ pairKey, ...cursorFilter(cursor) })
            .sort({ createdAt: -1, _id: -1 })
            .limit(limit + 1)
            .lean<MessageRow[]>();
    }

    async markRead(pairKey: string, receiverId: Id): Promise<number> {
        const result = await this.model.updateMany(
            { pairKey, receiverId, readAt: null },
            { $set: { readAt: new Date() } }
        );
        return result.modifiedCount;
    }

    async unreadCounts(receiverId: Id, pairKeys: string[]): Promise<Map<string, number>> {
        if (pairKeys.length === 0) return new Map();
        const rows = await this.model.aggregate<{ _id: string; count: number }>([
            { $match: { receiverId: toObjectId(receiverId), readAt: null, pairKey: { $in: pairKeys } } },
            { $group: { _id: "$pairKey", count: { $sum: 1 } } },
        ]);
        return new Map(rows.map((row) => [row._id, row.count]));
    }

    async deleteById(id: Id, session?: ClientSession): Promise<boolean> {
        return Boolean(await this.deleteOne({ _id: id }, session));
    }

    async findLatest(pairKey: string, session?: ClientSession): Promise<MessageRow | null> {
        return this.model
            .findOne({ pairKey }, null, { session })
            .sort({ createdAt: -1, _id: -1 })
            .lean<MessageRow>();
    }
}
