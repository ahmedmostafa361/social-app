import { GraphQLError, type GraphQLErrorExtensions } from "graphql";
import type { AppError } from "../lib/errors/app.error.js";
import { normalizeError } from "../lib/errors/error.handler.js";
import { logger } from "../pkg/logger/logger.js";

export interface GraphQLErrorBody {
    message: string;
    extensions: { code: string; status: number; details?: Record<string, unknown>; correlationId: string };
}

const INTERNAL_MESSAGE = "Something went wrong";

const extensionsOf = (error: AppError, correlationId: string): GraphQLErrorExtensions => ({
    code: error.code ?? "ERROR",
    status: error.statusCode,
    ...(error.details ? { details: error.details } : {}),
    correlationId,
});

const located = (error: GraphQLError, message: string, extensions: GraphQLErrorExtensions): GraphQLError =>
    new GraphQLError(message, {
        nodes: error.nodes ?? null,
        source: error.source ?? null,
        positions: error.positions ?? null,
        path: error.path ?? null,
        extensions,
    });

const logFailure = (error: unknown, appError: AppError | null, correlationId: string, path?: string): void => {
    if (appError && appError.statusCode < 500) {
        logger.warn(appError.message, { code: appError.code, statusCode: appError.statusCode, correlationId, path });
        return;
    }
    logger.error(error instanceof Error ? error.message : String(error), {
        stack: error instanceof Error ? error.stack : undefined,
        correlationId,
        path,
    });
};

export function errorBody(error: unknown, correlationId: string, path = "/graphql"): GraphQLErrorBody {
    const appError = normalizeError(error);
    logFailure(error, appError, correlationId, path);

    if (!appError || appError.statusCode >= 500) {
        return { message: INTERNAL_MESSAGE, extensions: { code: "INTERNAL_ERROR", status: 500, correlationId } };
    }
    return {
        message: appError.message,
        extensions: {
            code: appError.code ?? "ERROR",
            status: appError.statusCode,
            ...(appError.details ? { details: appError.details } : {}),
            correlationId,
        },
    };
}

export function formatGraphQLError(error: Readonly<GraphQLError | Error>, correlationId: string): GraphQLError {
    if (!(error instanceof GraphQLError)) {
        return new GraphQLError(error.message, { extensions: { code: "BAD_REQUEST", status: 400, correlationId } });
    }

    if (!error.path) {
        const code = error.message.startsWith("Syntax Error") ? "GRAPHQL_PARSE_FAILED" : "GRAPHQL_VALIDATION_FAILED";
        return located(error, error.message, { code, status: 400, correlationId });
    }

    const original = error.originalError;
    const appError = original ? normalizeError(original) : null;
    logFailure(original ?? error, appError, correlationId, error.path.join("."));

    if (!appError || appError.statusCode >= 500) {
        return located(error, INTERNAL_MESSAGE, { code: "INTERNAL_ERROR", status: 500, correlationId });
    }
    return located(error, appError.message, extensionsOf(appError, correlationId));
}
