export const TEST_KEY_PREFIX = "social-test:";

export const DELETE_BY_PREFIX_BATCH = 500;

export const assertTestPrefix = (providerPrefix: string, prefix: string): string => {
    const full = `${providerPrefix}${prefix}`;
    if (!full.startsWith(TEST_KEY_PREFIX)) {
        throw new Error(`deleteByPrefix refuses to run: "${full}" does not start with "${TEST_KEY_PREFIX}"`);
    }
    return full;
};

export const toScanPattern = (fullPrefix: string): string => `${fullPrefix.replace(/[\*?[\]]/g, "\$&")}*`;
