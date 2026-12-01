import type { z } from "zod";
import type { AuthUser } from "../lib/middleware/auth.guard.js";

declare global {
    namespace Express {
        interface Request {
            correlationId: string;
            user?: AuthUser;
            validated?: { body?: unknown; params?: unknown; query?: unknown };
            validatedSchemas?: { body?: z.ZodType; params?: z.ZodType; query?: z.ZodType };
        }
    }
}

export {};
