import { Types, type ClientSession } from "mongoose";
import { injectable } from "tsyringe";
import { AbstractRepository } from "../../../lib/db/abstract.repository.js";
import { skipFor } from "../../../lib/utils/pagination.js";
import { FriendRequest, pairKeyOf, type IFriendRequest } from "../model/friend-request.model.js";

type Id = Types.ObjectId | string;

export interface FriendRequestRow {
    _id: Types.ObjectId;
    senderId: Types.ObjectId;
    receiverId: Types.ObjectId;
    createdAt: Date;
}

@injectable()
export class FriendRequestRepository extends AbstractRepository<IFriendRequest> {
    constructor() {
        super(FriendRequest);
    }

    async insert(senderId: Id, receiverId: Id, session?: ClientSession) {
        return this.create(
            {
                senderId: new Types.ObjectId(String(senderId)),
                receiverId: new Types.ObjectId(String(receiverId)),
                pairKey: pairKeyOf(senderId, receiverId),
            },
            session
        );
    }

    async findBetween(first: Id, second: Id): Promise<FriendRequestRow | null> {
        return this.model
            .findOne({ pairKey: pairKeyOf(first, second) })
            .select("senderId receiverId createdAt")
            .lean<FriendRequestRow>();
    }

    async existsFrom(senderId: Id, receiverId: Id): Promise<boolean> {
        return this.exists({ senderId, receiverId });
    }

    async deleteFrom(senderId: Id, receiverId: Id, session?: ClientSession) {
        return this.deleteOne({ senderId, receiverId }, session);
    }

    async deleteBetween(first: Id, second: Id, session?: ClientSession) {
        return this.deleteOne({ pairKey: pairKeyOf(first, second) }, session);
    }

    async deleteById(id: Id): Promise<boolean> {
        return Boolean(await this.deleteOne({ _id: id }));
    }

    private async listBy(
        field: "senderId" | "receiverId",
        userId: Id,
        page: number,
        limit: number
    ): Promise<{ rows: FriendRequestRow[]; total: number }> {
        const filter = { [field]: userId };
        const [rows, total] = await Promise.all([
            this.model
                .find(filter)
                .select("senderId receiverId createdAt")
                .sort({ createdAt: -1, _id: -1 })
                .skip(skipFor(page, limit))
                .limit(limit)
                .lean<FriendRequestRow[]>(),
            this.model.countDocuments(filter),
        ]);
        return { rows, total };
    }

    async listIncoming(userId: Id, page: number, limit: number) {
        return this.listBy("receiverId", userId, page, limit);
    }

    async listOutgoing(userId: Id, page: number, limit: number) {
        return this.listBy("senderId", userId, page, limit);
    }
}
