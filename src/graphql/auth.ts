import { AppError } from "../lib/errors/app.error.js";
import type { AuthUser } from "../lib/middleware/auth.guard.js";
import type { GraphQLContext } from "./context.js";

export const unauthenticated = (): AppError =>
    new AppError("Authentication required", 401, { code: "UNAUTHENTICATED" });

export function requireAuth(ctx: GraphQLContext): AuthUser {
    if (!ctx.viewer) throw unauthenticated();
    return ctx.viewer;
}
