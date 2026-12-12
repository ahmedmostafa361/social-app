import crypto from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { inject, injectable } from "tsyringe";
import type { ICacheProvider } from "../../pkg/cache/cache.interface.js";
import { logger } from "../../pkg/logger/logger.js";
import { TOKENS } from "../di/tokens.js";
import type { BackgroundRunner } from "../utils/background.js";

type Id = { toString(): string } | string;

export const RESPONSE_CACHE_MAX_BODY_BYTES = 256 * 1024;
export const CACHE_VERSION_TTL_SECONDS = 86_400;
export const CACHE_HEADER = "X-Cache";

export const cacheVersion = {
    user: (id: Id): string => `ver:user:${String(id)}`,
    posts: (id: Id): string => `ver:posts:${String(id)}`,
    post: (id: Id): string => `ver:post:${String(id)}`,
    comment: (id: Id): string => `ver:comment:${String(id)}`,
};

export type CacheScope = (req: Request) => Promise<string[]> | string[];

export interface WithCacheOptions {
    name: string;
    ttl: number;
    scope: CacheScope;
    maxBodyBytes?: number;
}

export type CacheMiddleware = RequestHandler & { cache: { name: string; ttl: number } };

interface StoredResponse {
    status: number;
    body: unknown;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const normalizeUrl = (originalUrl: string): string => {
    const url = new URL(originalUrl, "http://cache.local");
    const params = [...url.searchParams.entries()].sort(([leftKey, leftValue], [rightKey, rightValue]) =>
        leftKey === rightKey ? leftValue.localeCompare(rightValue) : leftKey.localeCompare(rightKey)
    );
    const query = new URLSearchParams(params).toString();
    return query ? `${url.pathname}?${query}` : url.pathname;
};

@injectable()
export class ResponseCache {
    constructor(
        @inject(TOKENS.providers.Cache) private readonly cache: ICacheProvider,
        @inject(TOKENS.utils.Background) private readonly background: BackgroundRunner
    ) {}

    withCache({ name, ttl, scope, maxBodyBytes = RESPONSE_CACHE_MAX_BODY_BYTES }: WithCacheOptions): CacheMiddleware {
        const middleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
            if (req.method !== "GET" || !this.cache.isReady()) {
                next();
                return;
            }

            const viewerId = req.user?.userId;
            let key: string;
            let hit: string | null;
            try {
                const versionKeys = [...new Set([...(await scope(req)), ...(viewerId ? [cacheVersion.user(viewerId)] : [])])];
                const versions = await this.cache.getMany(versionKeys);
                const hash = crypto.createHash("sha1").update(normalizeUrl(req.originalUrl)).digest("hex");
                key = `cache:${name}:${viewerId ?? "anon"}:${versions.map((value) => value ?? "0").join(".")}:${hash}`;
                hit = await this.cache.get(key);
            } catch (error) {
                logger.warn("Response cache read failed, serving uncached", { name, error: errorMessage(error) });
                next();
                return;
            }

            if (hit !== null) {
                try {
                    const stored = JSON.parse(hit) as StoredResponse;
                    res.setHeader(CACHE_HEADER, "HIT");
                    res.status(stored.status).json(stored.body);
                    return;
                } catch (error) {
                    logger.warn("Response cache entry is unreadable, serving uncached", { name, error: errorMessage(error) });
                }
            }

            res.setHeader(CACHE_HEADER, "MISS");
            const send = res.json.bind(res);
            res.json = (body: unknown) => {
                res.json = send;
                this.store(name, key, ttl, maxBodyBytes, res, body);
                return send(body);
            };
            next();
        };

        return Object.assign(middleware, { cache: { name, ttl } });
    }

    private store(name: string, key: string, ttl: number, maxBodyBytes: number, res: Response, body: unknown): void {
        if (res.statusCode !== 200 || res.getHeader("Set-Cookie") !== undefined) return;

        let serialized: string | undefined;
        try {
            serialized = JSON.stringify(body);
        } catch {
            return;
        }
        if (serialized === undefined || Buffer.byteLength(serialized) > maxBodyBytes) return;
        const payload = `{"status":${res.statusCode},"body":${serialized}}`;

        this.background.run(async () => {
            try {
                await this.cache.set(key, payload, ttl);
            } catch (error) {
                logger.warn("Response cache write failed", { name, error: errorMessage(error) });
            }
        });
    }

    bump(...versionKeys: string[]): void {
        const keys = [...new Set(versionKeys)];
        if (keys.length === 0) return;

        this.background.run(async () => {
            if (!this.cache.isReady()) return;
            try {
                for (const key of keys) {
                    await this.cache.increment(key);
                    await this.cache.expire(key, CACHE_VERSION_TTL_SECONDS);
                }
            } catch (error) {
                logger.warn("Response cache version bump failed", { keys: keys.length, error: errorMessage(error) });
            }
        });
    }
}
