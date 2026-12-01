import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
    resolve: {
        alias: [
            {
                find: /^(\.\.\/)+src\/lib\/cache\/cache\.js$/,
                replacement: path.resolve(import.meta.dirname, "test/setup/mirror/src/lib/cache/cache.ts"),
            },
        ],
    },
    test: {
        include: ["test/baseline/**/*.test.ts", "test/di.test.ts"],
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
