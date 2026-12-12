import type { Types } from "mongoose";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens.js";
import { buildCursorPage, type Cursor, type CursorPage } from "../../../lib/utils/cursor.js";
import type { FriendListRepository } from "../../friend/repository/friend-list.repository.js";
import type { UserMapper } from "../../user/mapper/user.mapper.js";
import type { FollowRepository } from "../../user/repository/follow.repository.js";
import type { UserRepository } from "../../user/repository/user.repository.js";
import type { AccessService } from "../../user/service/access.service.js";
import type { PostRepository } from "../repository/post.repository.js";
import type { PostService, PostView } from "./post.service.js";

@injectable()
export class FeedService {
    constructor(
        @inject(TOKENS.repositories.Post) private readonly posts: PostRepository,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.repositories.Follow) private readonly follows: FollowRepository,
        @inject(TOKENS.repositories.FriendList) private readonly friendLists: FriendListRepository,
        @inject(TOKENS.services.Access) private readonly access: AccessService,
        @inject(TOKENS.services.Post) private readonly postService: PostService,
        @inject(TOKENS.utils.UserMapper) private readonly mapper: UserMapper
    ) {}

    async authorIds(viewerId: string): Promise<Types.ObjectId[]> {
        const [following, friends, blocked] = await Promise.all([
            this.follows.findAcceptedFollowingIds(viewerId),
            this.friendLists.findFriendIds(viewerId),
            this.access.blockedIdsFor(viewerId),
        ]);

        const blockedSet = new Set(blocked.map(String));
        const candidates = new Map<string, Types.ObjectId>();
        for (const id of [...following, ...friends]) {
            if (!blockedSet.has(String(id))) candidates.set(String(id), id);
        }

        return this.users.findActiveIds([viewerId, ...candidates.values()]);
    }

    async list(viewerId: string, query: { cursor?: Cursor | undefined; limit: number }): Promise<CursorPage<PostView>> {
        const authorIds = await this.authorIds(viewerId);
        if (authorIds.length === 0) return { items: [], nextCursor: null, hasNextPage: false };

        const rows = await this.posts.feedQuery(viewerId, authorIds, query.cursor, query.limit);
        const page = buildCursorPage(rows, query.limit);

        const pageAuthorIds = [...new Map(page.items.map((post) => [String(post.userId), post.userId])).values()];
        const authorRows = await this.users.findPublicByIds(pageAuthorIds);
        const authors = new Map((await this.mapper.toPublicUsers(authorRows)).map((author) => [String(author._id), author]));

        const items: PostView[] = [];
        for (const post of page.items) {
            const author = authors.get(String(post.userId));
            if (author) items.push(await this.postService.toView(post, author, viewerId));
        }

        return { ...page, items };
    }
}
