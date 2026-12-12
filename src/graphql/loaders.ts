import DataLoader from "dataloader";
import { Types } from "mongoose";
import type { CommentService, CommentView } from "../modules/comment/service/comment.service.js";
import type { PublicUser } from "../modules/user/interface/user.interface.js";
import type { UserMapper } from "../modules/user/mapper/user.mapper.js";
import type { UserRepository } from "../modules/user/repository/user.repository.js";

export interface ReplyPreviewKey {
    parentId: Types.ObjectId;
    limit: number;
}

export interface Loaders {
    publicUser: DataLoader<string, PublicUser | null>;
    replyPreview: DataLoader<ReplyPreviewKey, CommentView[], string>;
}

export interface LoaderDeps {
    users: UserRepository;
    mapper: UserMapper;
    comments: CommentService;
}

export function createLoaders(deps: LoaderDeps, viewerId: string | undefined): Loaders {
    const publicUser = new DataLoader<string, PublicUser | null>(async (ids) => {
        const rows = await deps.users.findPublicByIds(ids.map((id) => new Types.ObjectId(id)));
        const users = new Map((await deps.mapper.toPublicUsers(rows)).map((user) => [String(user._id), user]));
        return ids.map((id) => users.get(id) ?? null);
    });

    const replyPreview = new DataLoader<ReplyPreviewKey, CommentView[], string>(
        async (keys) => {
            const byLimit = new Map<number, Types.ObjectId[]>();
            for (const key of keys) byLimit.set(key.limit, [...(byLimit.get(key.limit) ?? []), key.parentId]);

            const results = new Map<string, CommentView[]>();
            for (const [limit, parentIds] of byLimit) {
                const previews = await deps.comments.previewReplies(viewerId, parentIds, limit);
                for (const parentId of parentIds) {
                    results.set(`${String(parentId)}:${limit}`, previews.get(String(parentId)) ?? []);
                }
            }
            return keys.map((key) => results.get(`${String(key.parentId)}:${key.limit}`) ?? []);
        },
        { cacheKeyFn: (key) => `${String(key.parentId)}:${key.limit}` }
    );

    return { publicUser, replyPreview };
}
