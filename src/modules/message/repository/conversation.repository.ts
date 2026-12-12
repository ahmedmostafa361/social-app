import { Types, type ClientSession } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { cursorFilter, type Cursor } from "../../../lib/utils/cursor.js";
import type { ConversationRow } from "../interface/message.interface.js";
import { Conversation, type IConversation, type ILastMessage } from "../model/conversation.model.js";
import { MESSAGE_LIMITS } from "../model/message.model.js";

type Id = Types.ObjectId | string;

const isDuplicateKey = (error: unknown): boolean =>
    typeof error === "object" && error !== null && "code" in error && error.code === 11000;

const toObjectId = (id: Id): Types.ObjectId => (typeof id === "string" ? new Types.ObjectId(id) : id);

export const lastMessageOf = (message: {
    _id: Types.ObjectId;
    senderId: Types.ObjectId;
    content: string;
    createdAt: Date;
}): ILastMessage => ({
    _id: message._id,
    senderId: message.senderId,
    content: message.content.slice(0, MESSAGE_LIMITS.previewLength),
    createdAt: message.createdAt,
});

@injectable()
export class ConversationRepository extends AbstractRepository<IConversation> {
    constructor() {
        super(Conversation);
    }

    async ensure(pairKey: string, participants: Id[]): Promise<void> {
        const sorted = participants.map(toObjectId).sort((a, b) => String(a).localeCompare(String(b)));
        try {
            await this.model.updateOne(
                { pairKey },
                { $setOnInsert: { pairKey, participants: sorted, lastMessage: null, lastMessageAt: null } },
                { upsert: true }
            );
        } catch (error) {
            if (!isDuplicateKey(error)) throw error;
        }
    }

    async touch(pairKey: string, last: ILastMessage, session?: ClientSession): Promise<boolean> {
        const result = await this.model.updateOne(
            {
                pairKey,
                $or: [
                    { lastMessageAt: null },
                    { lastMessageAt: { $lt: last.createdAt } },
                    { lastMessageAt: last.createdAt, "lastMessage._id": { $lt: last._id } },
                ],
            },
            { $set: { lastMessage: last, lastMessageAt: last.createdAt } },
            { session }
        );
        return result.matchedCount > 0;
    }

    async refreshLast(pairKey: string, last: ILastMessage | null, session?: ClientSession): Promise<void> {
        await this.model.updateOne(
            { pairKey },
            { $set: { lastMessage: last, lastMessageAt: last?.createdAt ?? null } },
            { session }
        );
    }

    async listForUser(
        userId: Id,
        excludeIds: Id[],
        cursor: Cursor | undefined,
        limit: number
    ): Promise<ConversationRow[]> {
        return this.model
            .find({
                participants: excludeIds.length > 0 ? { $all: [toObjectId(userId)], $nin: excludeIds } : toObjectId(userId),
                lastMessageAt: { $type: "date" },
                ...cursorFilter(cursor, "lastMessageAt"),
            })
            .sort({ lastMessageAt: -1, _id: -1 })
            .limit(limit + 1)
            .lean<ConversationRow[]>();
    }
}
