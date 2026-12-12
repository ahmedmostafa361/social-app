import "reflect-metadata";
import http from "node:http";
import { container } from "tsyringe";
import { createApp } from "./app.js";
import { env } from "./lib/config/env.js";
import { connectDB, disconnectDB } from "./lib/db/connection.js";
import { registerDependencies } from "./lib/di/container.js";
import { TOKENS } from "./lib/di/tokens.js";
import type { BackgroundRunner } from "./lib/utils/background.js";
import type { ChatGateway } from "./modules/message/gateway/chat.gateway.js";
import type { PushService } from "./modules/notification/service/push.service.js";
import type { ICacheProvider } from "./pkg/cache/cache.interface.js";
import { logger } from "./pkg/logger/logger.js";

registerDependencies(container);

const cacheProvider = container.resolve<ICacheProvider>(TOKENS.providers.Cache);
const background = container.resolve<BackgroundRunner>(TOKENS.utils.Background);
const server = http.createServer(createApp(container));
const chat = container.resolve<ChatGateway>(TOKENS.controllers.ChatGateway);
chat.attach(server);

const BACKGROUND_DRAIN_MS = 5_000;

let shuttingDown = false;

function shutdown(signal: string, exitCode = 0): void {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received, shutting down`);

    void chat
        .close()
        .then(() => background.drain(BACKGROUND_DRAIN_MS))
        .then(() => Promise.allSettled([disconnectDB(), cacheProvider.disconnect()]))
        .then(() => process.exit(exitCode))
        .catch(() => process.exit(1));
    server.closeIdleConnections();

    setTimeout(() => process.exit(1), 10_000).unref();
}

async function start(): Promise<void> {
    await Promise.all([connectDB(), cacheProvider.connect()]);
    container.resolve<PushService>(TOKENS.services.Push).logStatus();
    server.listen(env.port, () => {
        logger.info(`Server running on port ${env.port}`, { env: env.nodeEnv });
    });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("unhandledRejection", (reason: unknown) => {
    logger.error("Unhandled promise rejection", {
        reason: reason instanceof Error ? reason.message : String(reason),
        stack: reason instanceof Error ? reason.stack : undefined,
    });
});
process.on("uncaughtException", (error: Error) => {
    logger.error("Uncaught exception", { error: error.message, stack: error.stack });
    shutdown("uncaughtException", 1);
});

start().catch((error: unknown) => {
    logger.error("Failed to start server", { error: error instanceof Error ? error.message : String(error) });
    process.exit(1);
});
