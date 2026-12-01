import { env } from "../../../../../../src/lib/config/env.js";
import { FakeCacheProvider } from "../../../../../fakes/fake-cache.provider.js";

export const cacheProvider = new FakeCacheProvider({ keyPrefix: env.redis.keyPrefix });
