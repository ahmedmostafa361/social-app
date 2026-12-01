import supertest from "supertest";
import { container, type DependencyContainer } from "tsyringe";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { env } from "../../src/lib/config/env.js";
import { registerDependencies } from "../../src/lib/di/container.js";
import { TOKENS } from "../../src/lib/di/tokens.js";
import { FakeCacheProvider, fakeCache } from "../fakes/fake-cache.provider.js";
import { FakeCloudProvider, fakeCloud } from "../fakes/fake-cloud.provider.js";
import { fakeGoogle, fakeVerifyGoogleToken } from "../fakes/fake-google.verifier.js";
import { FakeMailProvider, fakeMail } from "../fakes/fake-mail.provider.js";
import { FakeNotificationProvider, fakePush } from "../fakes/fake-notification.provider.js";
import { db } from "./db.js";
import { assertTestKeyPrefix } from "./redis.js";

export const fakes = {
    cloud: fakeCloud,
    mail: fakeMail,
    push: fakePush,
    google: fakeGoogle,
    cache: fakeCache,

    reset(): void {
        fakeCloud.reset();
        fakeMail.reset();
        fakePush.reset();
        fakeGoogle.reset();
        fakeCache.reset();
    },
};

export const settle = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const advanceTime = (ms: number): void => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + ms);
};

export interface ApiResponse {
    status: number;
    body: Record<string, any>;
    headers: Record<string, any>;
}

export const expectError = (res: ApiResponse, status: number, code: string): void => {
    expect(res.status).toBe(status);
    expect(res.body["success"]).toBe(false);
    expect(res.body["code"]).toBe(code);
};

export function buildTestContainer(): DependencyContainer {
    const testContainer = registerDependencies(container.createChildContainer());

    testContainer.register(TOKENS.providers.Cloud, { useValue: new FakeCloudProvider() });
    testContainer.register(TOKENS.providers.Cache, {
        useValue: new FakeCacheProvider({ keyPrefix: env.redis.keyPrefix }),
    });
    testContainer.register(TOKENS.providers.Mail, { useValue: new FakeMailProvider() });
    testContainer.register(TOKENS.providers.Notification, { useValue: new FakeNotificationProvider() });
    testContainer.register(TOKENS.providers.GoogleVerifier, { useValue: { verify: fakeVerifyGoogleToken } });

    return testContainer;
}

export function useTestApp() {
    const container = buildTestContainer();
    const request = supertest(createApp(container));

    beforeAll(async () => {
        assertTestKeyPrefix();
        await db.connect();
    });

    beforeEach(async () => {
        await db.clear();
        fakes.reset();
    });

    afterEach(async () => {
        vi.useRealTimers();
        await settle();
    });

    afterAll(async () => {
        await db.drop();
        await db.disconnect();
    });

    return { request, fakes, db, container };
}
