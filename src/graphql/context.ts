import type { Request } from "express";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../lib/di/tokens.js";
import { extractAccessToken, type AuthGuard, type AuthUser } from "../lib/middleware/auth.guard.js";
import type { CommentService } from "../modules/comment/service/comment.service.js";
import type { UserMapper } from "../modules/user/mapper/user.mapper.js";
import type { UserRepository } from "../modules/user/repository/user.repository.js";
import { createLoaders, type Loaders } from "./loaders.js";

export type GraphQLContext = {
    viewer: AuthUser | null;
    correlationId: string;
    loaders: Loaders;
};

@injectable()
export class GraphQLContextFactory {
    constructor(
        @inject(TOKENS.utils.AuthGuard) private readonly authGuard: AuthGuard,
        @inject(TOKENS.repositories.User) private readonly users: UserRepository,
        @inject(TOKENS.utils.UserMapper) private readonly mapper: UserMapper,
        @inject(TOKENS.services.Comment) private readonly comments: CommentService
    ) {}

    async create(req: Request): Promise<GraphQLContext> {
        const token = extractAccessToken(req);
        const viewer = token ? (await this.authGuard.authenticate(token)).user : null;
        return {
            viewer,
            correlationId: req.correlationId,
            loaders: createLoaders({ users: this.users, mapper: this.mapper, comments: this.comments }, viewer?.userId),
        };
    }
}
