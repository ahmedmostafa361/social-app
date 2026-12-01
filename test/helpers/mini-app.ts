import express, { type Express } from "express";
import supertest from "supertest";
import { vi } from "vitest";
import { globalErrorHandler, notFoundHandler } from "../../src/lib/errors/error.handler.js";
import { correlationId } from "../../src/lib/middleware/correlation-id.js";

export { input, validate } from "../../src/lib/validation/validate.middleware.js";
export { globalErrorHandler };

export function miniApp(register: (app: Express) => void) {
    const app = express();
    app.use(correlationId);
    app.use(express.json({ limit: "100kb" }));
    register(app);
    app.use(notFoundHandler);
    app.use(globalErrorHandler);
    return { app, request: supertest(app) };
}

const withProcessEnv = async <T>(overrides: Record<string, string>, run: () => Promise<T>): Promise<T> => {
    const original = { ...process.env };
    vi.resetModules();
    Object.assign(process.env, overrides);
    try {
        return await run();
    } finally {
        for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
        Object.assign(process.env, original);
        vi.resetModules();
    }
};

export const miniAppWithEnv = (
    overrides: Record<string, string>,
    register: (app: Express, modules: { uploadWebhookGuard: express.RequestHandler }) => void
) =>
    withProcessEnv(overrides, async () => {
        const { globalErrorHandler: handler, notFoundHandler: notFound } = await import(
            "../../src/lib/errors/error.handler.js"
        );
        const { correlationId: correlation } = await import("../../src/lib/middleware/correlation-id.js");
        const { uploadWebhookGuard } = await import("../../src/lib/middleware/webhook.guard.js");
        const app = express();
        app.use(correlation);
        app.use(express.json());
        register(app, { uploadWebhookGuard });
        app.use(notFound);
        app.use(handler);
        return supertest(app);
    });

export const callErrorHandler = (error: unknown, res: Record<string, unknown>) => {
    const next = vi.fn();
    globalErrorHandler(error, { correlationId: "test-correlation", originalUrl: "/x" } as never, res as never, next);
    return next;
};
