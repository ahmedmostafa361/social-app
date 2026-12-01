import { model, Schema, type Types } from "mongoose";

export interface IBlock {
    blockerId: Types.ObjectId;
    blockedId: Types.ObjectId;
    createdAt: Date;
}

const blockSchema = new Schema<IBlock>(
    {
        blockerId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        blockedId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    },
    { timestamps: { createdAt: true, updatedAt: false } }
);

blockSchema.index({ blockerId: 1, blockedId: 1 }, { unique: true });
blockSchema.index({ blockedId: 1, blockerId: 1 });
blockSchema.index({ blockerId: 1, createdAt: -1, _id: -1 });

export const Block = model<IBlock>("Block", blockSchema);
