import { TEST_KEY_PREFIX } from "../../src/pkg/cache/prefix-guard.js";
import { fakeCache } from "../fakes/fake-cache.provider.js";

export const cacheKeyPrefix = (): string => fakeCache.keyPrefix;

export const assertTestKeyPrefix = (): void => {
    if (!cacheKeyPrefix().startsWith(TEST_KEY_PREFIX)) {
        throw new Error(`Test cache prefix "${cacheKeyPrefix()}" must start with "${TEST_KEY_PREFIX}"`);
    }
};

export const cache = fakeCache;
