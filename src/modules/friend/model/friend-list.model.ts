import { model, Schema, type Types } from "mongoose";

export const FRIEND_LIMITS = { maxFriends: 5000 } as const;

export interface IFriendList {
    userId: Types.ObjectId;
    friends: Types.ObjectId[];
    createdAt: Date;
    updatedAt: Date;
}

const friendListSchema = new Schema<IFriendList>(
    {
        userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        friends: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: [] },
    },
    { timestamps: true }
);

friendListSchema.index({ userId: 1 }, { unique: true });

export const FriendList = model<IFriendList>("FriendList", friendListSchema);
