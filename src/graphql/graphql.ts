import { makeExecutableSchema } from "@graphql-tools/schema";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { GraphQLSchema } from "graphql";
import { createHandler, type Response as HandlerResponse } from "graphql-http";
import type { DependencyContainer } from "tsyringe";
import { env } from "../lib/config/env.js";
import { TOKENS } from "../lib/di/tokens.js";
import { buildCommentResolvers } from "./comment/comment.resolver.js";
import { commentTypeDefs } from "./comment/comment.type.js";
import { commonResolvers, commonTypeDefs } from "./common.type.js";
import type { GraphQLContext, GraphQLContextFactory } from "./context.js";
import { errorBody, formatGraphQLError } from "./errors.js";
import { buildMessageResolvers } from "./message/message.resolver.js";
import { messageTypeDefs } from "./message/message.type.js";
import { buildNotificationResolvers } from "./notification/notification.resolver.js";
import { notificationTypeDefs } from "./notification/notification.type.js";
import { buildPostResolvers } from "./post/post.resolver.js";
import { postTypeDefs } from "./post/post.type.js";
import { graphqlValidationRules } from "./rules.js";
import { buildUserResolvers } from "./user/user.resolver.js";
import { userTypeDefs } from "./user/user.type.js";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

const STATUS_CODES: Record<number, string> = {
    405: "METHOD_NOT_ALLOWED",
    406: "NOT_ACCEPTABLE",
    415: "UNSUPPORTED_MEDIA_TYPE",
};

export function buildGraphQLSchema(container: DependencyContainer): GraphQLSchema {
    return makeExecutableSchema<GraphQLContext>({
        typeDefs: [commonTypeDefs, userTypeDefs, postTypeDefs, commentTypeDefs, notificationTypeDefs, messageTypeDefs],
        resolvers: [
            commonResolvers,
            buildUserResolvers(container),
            buildPostResolvers(container),
            buildCommentResolvers(container),
            buildNotificationResolvers(container),
            buildMessageResolvers(container),
        ],
    });
}

const contextFailure = (error: unknown, req: Request): HandlerResponse => {
    const body = errorBody(error, req.correlationId, req.originalUrl);
    const status = body.extensions.status;
    return [JSON.stringify({ errors: [body] }), { status, statusText: status === 401 ? "Unauthorized" : "Error", headers: JSON_HEADERS }];
};

const emptyBodyError = (status: number, statusText: string, correlationId: string): string | null => {
    const code = STATUS_CODES[status];
    if (!code) return null;
    return JSON.stringify({ errors: [{ message: statusText, extensions: { code, status, correlationId } }] });
};

export function buildGraphQLHandler(container: DependencyContainer): RequestHandler {
    const schema = buildGraphQLSchema(container);
    const contextFactory = container.resolve<GraphQLContextFactory>(TOKENS.utils.GraphQLContext);
    const validationRules = graphqlValidationRules(env.isProduction);

    return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        const handle = createHandler<Request, undefined, GraphQLContext>({
            schema,
            validationRules,
            context: () => contextFactory.create(req).catch((error: unknown) => contextFailure(error, req)),
            formatError: (error) => formatGraphQLError(error, req.correlationId),
        });

        try {
            const [body, init] = await handle({
                method: req.method,
                url: req.originalUrl,
                headers: req.headers,
                body: (req.body as Record<string, unknown> | undefined) ?? null,
                raw: req,
                context: undefined,
            });
            const payload = body ?? emptyBodyError(init.status, init.statusText, req.correlationId);
            res.status(init.status).set({ ...init.headers, ...(payload && !body ? JSON_HEADERS : {}) });
            res.end(payload ?? undefined);
        } catch (error) {
            next(error);
        }
    };
}

export function graphqlErrorHandler(error: unknown, req: Request, res: Response, next: NextFunction): void {
    if (res.headersSent) {
        next(error);
        return;
    }

    const body = errorBody(error, req.correlationId, req.originalUrl);
    const retryAfter = body.extensions.details?.["retryAfterSeconds"];
    if (typeof retryAfter === "number") res.setHeader("Retry-After", String(retryAfter));
    res.status(body.extensions.status).json({ errors: [body] });
}
