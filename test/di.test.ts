import { describe, expect, it } from "vitest";
import { TOKENS } from "../src/lib/di/tokens.js";
import type { ICloudProvider } from "../src/pkg/cloud/cloud.interface.js";
import type { MediaService } from "../src/lib/media/media.service.js";
import { fakeCloud } from "./fakes/fake-cloud.provider.js";
import { buildTestContainer } from "./helpers/app.js";

const allTokens = Object.entries(TOKENS).flatMap(([group, tokens]) =>
    Object.entries(tokens).map(([name, token]) => ({ id: `${group}.${name}`, token: token as symbol }))
);

describe("di: container", () => {
    it("has the five documented groups and no empty group", () => {
        expect(Object.keys(TOKENS)).toEqual(["providers", "repositories", "services", "controllers", "utils"]);
        for (const tokens of Object.values(TOKENS)) expect(Object.keys(tokens).length).toBeGreaterThan(0);
    });

    it("gives every token a unique description", () => {
        const descriptions = allTokens.map(({ token }) => token.description);

        expect(descriptions.every((description) => typeof description === "string" && description.length > 0)).toBe(
            true
        );
        expect(new Set(descriptions).size).toBe(allTokens.length);
    });

    it.each(allTokens)("resolves $id to the same instance every time", ({ token }) => {
        const c = buildTestContainer();

        const first = c.resolve(token);

        expect(first).toBeDefined();
        expect(first).not.toBeNull();
        expect(c.resolve(token)).toBe(first);
    });

    it("keeps separate containers isolated from each other", () => {
        const left = buildTestContainer();
        const right = buildTestContainer();

        expect(left.resolve(TOKENS.services.Auth)).not.toBe(right.resolve(TOKENS.services.Auth));
    });

    it("shares one instance of a dependency between the classes that use it", () => {
        const c = buildTestContainer();

        const users = c.resolve<{ users: unknown }>(TOKENS.services.User).users;

        expect(users).toBe(c.resolve(TOKENS.repositories.User));
        expect(c.resolve<{ users: unknown }>(TOKENS.services.Post).users).toBe(users);
    });

    it("lets one register call replace a provider for every class that uses it", async () => {
        const c = buildTestContainer();
        const replacement: ICloudProvider = {
            upload: async () => undefined,
            createUploadUrl: async () => "https://override.test/upload",
            createDownloadUrl: async (key) => `https://override.test/download/${key}`,
            getObjectInfo: async () => null,
            readBytes: async () => Buffer.alloc(0),
            delete: async () => undefined,
            deleteMany: async () => undefined,
        };

        c.register(TOKENS.providers.Cloud, { useValue: replacement });

        expect(c.resolve(TOKENS.providers.Cloud)).toBe(replacement);
        expect(await c.resolve<MediaService>(TOKENS.utils.Media).fileUrl("a/b.png")).toBe(
            "https://override.test/download/a/b.png"
        );
        expect(c.resolve<{ cloud: unknown }>(TOKENS.services.ProfilePicture).cloud).toBe(replacement);
    });

    it("does not leak an override into another container", async () => {
        const overridden = buildTestContainer();
        const untouched = buildTestContainer();

        overridden.register(TOKENS.providers.Cloud, {
            useValue: { ...fakeCloud, createDownloadUrl: async () => "https://override.test" },
        });

        expect(await untouched.resolve<MediaService>(TOKENS.utils.Media).fileUrl("a/b.png")).toContain(
            "https://fake-s3.test/download/a/b.png"
        );
    });
});
