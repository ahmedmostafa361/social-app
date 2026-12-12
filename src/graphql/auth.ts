import { unauthenticated, type AuthUser } from "../lib/middleware/auth.guard.js";
import type { GraphQLContext } from "./context.js";

export { unauthenticated };

export function requireAuth(ctx: GraphQLContext): AuthUser {
    if (!ctx.viewer) throw unauthenticated();
    return ctx.viewer;
}
