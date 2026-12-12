import type { NextFunction, Request, RequestHandler, Response } from "express";
import { inject, injectable } from "tsyringe";
import type { ICacheProvider } from "../../pkg/cache/cache.interface.js";
import { logger } from "../../pkg/logger/logger.js";
import { TOKENS } from "../di/tokens.js";
import { AppError } from "../errors/app.error.js";

type IdentityResolver = (req: Request) => string;

export interface RateLimitOptions {
    name: string;
    windowSeconds: number;
    max: number;
    identity?: IdentityResolver;
    message?: string;
}

export type RateLimitRule = Omit<RateLimitOptions, "identity">;

export interface RateLimitResult {
    limit: number;
    remaining: number;
    exceeded: boolean;
    retryAfterSeconds: number;
}

const defaultIdentity: IdentityResolver = (req) => (req.user ? `user:${req.user.userId}` : `ip:${req.ip}`);

export const byIpAndEmail: IdentityResolver = (req) => {
    const body: unknown = req.body;
    const email =
        typeof body === "object" && body !== null && "email" in body ? String(body.email).trim().toLowerCase() : "";
    return `ip:${req.ip}:email:${email}`;
};

const rateLimited = (rule: RateLimitRule, retryAfterSeconds: number): AppError =>
    new AppError(rule.message ?? "Too many requests. Please try again later", 429, {
        code: "RATE_LIMITED",
        details: { retryAfterSeconds },
    });

@injectable()
export class RateLimiter {
    constructor(@inject(TOKENS.providers.Cache) private readonly cache: ICacheProvider) {}

    async consume({ name, windowSeconds, max }: RateLimitRule, identity: string): Promise<RateLimitResult | null> {
        if (!this.cache.isReady()) return null;

        const key = `rate:${name}:${identity}`;
        let count: number;

        try {
            count = await this.cache.increment(key);
            if (count === 1) await this.cache.expire(key, windowSeconds);
        } catch (error) {
            logger.warn("Rate limiter unavailable, allowing request", {
                name,
                error: error instanceof Error ? error.message : String(error),
            });
            return null;
        }

        const result = { limit: max, remaining: Math.max(max - count, 0), exceeded: count > max, retryAfterSeconds: 0 };
        if (!result.exceeded) return result;

        let retryAfterSeconds = windowSeconds;
        try {
            const ttl = await this.cache.ttl(key);
            if (ttl > 0) retryAfterSeconds = ttl;
            else await this.cache.expire(key, windowSeconds);
        } catch {
            retryAfterSeconds = windowSeconds;
        }

        return { ...result, retryAfterSeconds };
    }

    async assertWithin(rule: RateLimitRule, identity: string): Promise<void> {
        const result = await this.consume(rule, identity);
        if (result?.exceeded) throw rateLimited(rule, result.retryAfterSeconds);
    }

    limit({ identity = defaultIdentity, ...rule }: RateLimitOptions): RequestHandler {
        return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
            const result = await this.consume(rule, identity(req));
            if (!result) {
                next();
                return;
            }

            res.setHeader("X-RateLimit-Limit", String(result.limit));
            res.setHeader("X-RateLimit-Remaining", String(result.remaining));

            next(result.exceeded ? rateLimited(rule, result.retryAfterSeconds) : undefined);
        };
    }
}
