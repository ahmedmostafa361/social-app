import { model, Schema, type Types } from "mongoose";
import { attachmentSchema, type IAttachment } from "../../../lib/media/media.js";

export const COMMENT_LIMITS = Object.freeze({
    contentMaxLength: 1000,
    previewRepliesMax: 10,
});

export interface IComment {
    postId: Types.ObjectId;
    userId: Types.ObjectId;
    content: string;
    parentId: Types.ObjectId | null;
    repliesCount: number;
    replyToUserId?: Types.ObjectId;
    attachment?: IAttachment;
    isDeleted: boolean;
    deletedAt?: Date;
    editedAt?: Date;
    createdAt: Date;
    updatedAt: Date;
}

const commentSchema = new Schema<IComment>(
    {
        postId: {
            type: Schema.Types.ObjectId,
            ref: "Post",
            required: true,
        },
        userId: {
            type: Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },
        parentId: {
            type: Schema.Types.ObjectId,
            ref: "Comment",
            default: null,
        },
        repliesCount: {
            type: Number,
            default: 0,
            min: 0,
        },
        replyToUserId: {
            type: Schema.Types.ObjectId,
            ref: "User",
        },
        content: {
            type: String,
            trim: true,
            maxlength: COMMENT_LIMITS.contentMaxLength,
            default: "",
        },
        attachment: {
            type: attachmentSchema,
            default: undefined,
        },
        isDeleted: {
            type: Boolean,
            default: false,
        },
        deletedAt: Date,
        editedAt: Date,
    },
    { timestamps: true }
);

commentSchema.pre("validate", function () {
    if (!this.content && !this.attachment) {
        this.invalidate("content", "A comment needs text or an image");
    }
});

commentSchema.index({ postId: 1, parentId: 1, isDeleted: 1, createdAt: -1, _id: -1 });
commentSchema.index({ parentId: 1, isDeleted: 1, createdAt: 1, _id: 1 });
commentSchema.index({ userId: 1, createdAt: -1 });

export const Comment = model<IComment>("Comment", commentSchema);
