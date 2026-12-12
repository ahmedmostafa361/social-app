import express, { type Express } from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import { container as rootContainer, type DependencyContainer } from "tsyringe";
import { buildGraphQLHandler, graphqlErrorHandler } from "./graphql/graphql.js";
import { RATE_LIMITS } from "./lib/config/constants.js";
import { env } from "./lib/config/env.js";
import { TOKENS } from "./lib/di/tokens.js";
import { globalErrorHandler, notFoundHandler } from "./lib/errors/error.handler.js";
import { correlationId } from "./lib/middleware/correlation-id.js";
import type { RateLimiter } from "./lib/middleware/rate-limit.js";
import { buildApiRouter } from "./route.js";

export function createApp(container: DependencyContainer = rootContainer): Express {
    const app = express();

    app.set("trust proxy", env.trustProxy ? 1 : false);
    app.disable("x-powered-by");

    app.use(correlationId);
    app.use(helmet());
    app.use(
        cors({
            origin: env.corsOrigins,
            credentials: true,
            exposedHeaders: ["X-Correlation-ID", "Retry-After", "X-RateLimit-Limit", "X-RateLimit-Remaining"],
        })
    );
    app.use(express.json({ limit: "100kb" }));
    app.use(express.urlencoded({ extended: false, limit: "100kb" }));
    app.use(cookieParser());

    app.get("/health", (_req, res) => {
        res.status(200).json({ message: "Server is running", success: true, uptime: process.uptime() });
    });

    const graphqlLimit = container
        .resolve<RateLimiter>(TOKENS.utils.RateLimiter)
        .limit({ ...RATE_LIMITS.graphql, identity: (req) => `ip:${req.ip}` });
    app.post("/graphql", graphqlLimit, buildGraphQLHandler(container));
    app.use("/graphql", graphqlErrorHandler);

    app.use("/api", buildApiRouter(container));

    app.use(notFoundHandler);
    app.use(globalErrorHandler);

    return app;
}
