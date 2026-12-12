import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["test/baseline/**/*.test.ts", "test/regression/**/*.test.ts", "test/di.test.ts", "test/validation.test.ts", "test/errors.test.ts", "test/cache.test.ts"],
        environment: "node",
        pool: "forks",
        fileParallelism: false,
        testTimeout: 20_000,
        hookTimeout: 180_000,
        globalSetup: ["test/setup/global-setup.ts"],
        setupFiles: ["test/setup/env.ts"],
        restoreMocks: true,
    },
});
