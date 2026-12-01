import type { ICacheProvider } from "../../pkg/cache/cache.interface.js";
import { RedisCacheProvider } from "../../pkg/cache/redis.js";
import { UpstashCacheProvider } from "../../pkg/cache/upstash.js";
import { env } from "../config/env.js";

const createCacheProvider = (): ICacheProvider => {
    if (env.redis.upstashUrl && env.redis.upstashToken) {
        return new UpstashCacheProvider({
            url: env.redis.upstashUrl,
            token: env.redis.upstashToken,
            keyPrefix: env.redis.keyPrefix,
        });
    }

    return new RedisCacheProvider({
        host: env.redis.host,
        port: env.redis.port,
        password: env.redis.password,
        keyPrefix: env.redis.keyPrefix,
    });
};

export const cacheProvider = createCacheProvider();
