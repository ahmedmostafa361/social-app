import type { DependencyContainer } from "tsyringe";
import { assertTransactionsSupported, connectDB } from "../../src/lib/db/connection.js";
import { TOKENS } from "../../src/lib/di/tokens.js";
import { BackgroundRunner } from "../../src/lib/utils/background.js";
import type { CommentRepository } from "../../src/modules/comment/repository/comment.repository.js";
import type { PostRepository } from "../../src/modules/post/repository/post.repository.js";
import type { FollowRepository } from "../../src/modules/user/repository/follow.repository.js";
import { buildSearchFilter, type UserRepository } from "../../src/modules/user/repository/user.repository.js";
import { models } from "./db.js";

export { assertTransactionsSupported, BackgroundRunner, connectDB };

export const repositories = (container: DependencyContainer) => ({
    users: container.resolve<UserRepository>(TOKENS.repositories.User),
    follows: container.resolve<FollowRepository>(TOKENS.repositories.Follow),
    posts: container.resolve<PostRepository>(TOKENS.repositories.Post),
    comments: container.resolve<CommentRepository>(TOKENS.repositories.Comment),
});

export async function searchPlan(prefix: string): Promise<string> {
    const plan = await models.User.find(buildSearchFilter(`^${prefix}`, [])).explain("queryPlanner");
    return JSON.stringify(plan);
}
