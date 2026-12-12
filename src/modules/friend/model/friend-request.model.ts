import { model, Schema, type Types } from "mongoose";
import { pairKeyOf } from "../../../lib/utils/pair-key.js";

export interface IFriendRequest {
    senderId: Types.ObjectId;
    receiverId: Types.ObjectId;
    pairKey: string;
    createdAt: Date;
}

export { pairKeyOf };

const friendRequestSchema = new Schema<IFriendRequest>(
    {
        senderId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        receiverId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        pairKey: { type: String, required: true },
    },
    { timestamps: { createdAt: true, updatedAt: false } }
);

friendRequestSchema.index({ pairKey: 1 }, { unique: true });
friendRequestSchema.index({ senderId: 1, receiverId: 1 });
friendRequestSchema.index({ receiverId: 1, createdAt: -1, _id: -1 });
friendRequestSchema.index({ senderId: 1, createdAt: -1, _id: -1 });

export const FriendRequest = model<IFriendRequest>("FriendRequest", friendRequestSchema);
