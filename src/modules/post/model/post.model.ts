import { model, Schema, type Types } from "mongoose";
import { attachmentSchema, type IAttachment } from "../../../lib/media/media.js";
import { PostVisibility } from "../enum/enum.js";

export const POST_LIMITS = Object.freeze({
    contentMaxLength: 2000,
    maxAttachments: 4,
});

export interface IPost {
    content: string;
    userId: Types.ObjectId;
    attachments: Types.DocumentArray<IAttachment>;
    visibility: PostVisibility;
    commentsCount: number;
    reactionsCount: number;
    allowsComments: boolean;
    isDeleted: boolean;
    deletedAt?: Date;
    editedAt?: Date;
    createdAt: Date;
    updatedAt: Date;
}

const postSchema = new Schema<IPost>(
    {
        content: {
            type: String,
            trim: true,
            maxlength: POST_LIMITS.contentMaxLength,
            default: "",
        },
        userId: {
            type: Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },
        attachments: {
            type: [attachmentSchema],
            default: [],
            validate: {
                validator: (value: unknown[]) => value.length <= POST_LIMITS.maxAttachments,
                message: `A post can have at most ${POST_LIMITS.maxAttachments} attachments`,
            },
        },
        visibility: {
            type: String,
            enum: Object.values(PostVisibility),
            default: PostVisibility.PUBLIC,
        },
        commentsCount: {
            type: Number,
            default: 0,
            min: 0,
        },
        reactionsCount: {
            type: Number,
            default: 0,
            min: 0,
        },
        allowsComments: {
            type: Boolean,
            default: true,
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

postSchema.pre("validate", function () {
    if (!this.content && this.attachments.length === 0) {
        this.invalidate("content", "A post needs text or at least one attachment");
    }
});

postSchema.index({ userId: 1, isDeleted: 1, createdAt: -1, _id: -1 });

export const Post = model<IPost>("Post", postSchema);
