import type { IExecutableSchemaDefinition } from "@graphql-tools/schema";
import { GraphQLError, GraphQLScalarType, Kind } from "graphql";
import type { Pagination } from "../lib/utils/pagination.js";
import type { GraphQLContext } from "./context.js";

export type Resolvers = Exclude<NonNullable<IExecutableSchemaDefinition<GraphQLContext>["resolvers"]>, unknown[]>;

export type Args = Record<string, unknown>;

export const idOf = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

export const pageOf = <T>(items: T[], pagination: Pagination): { items: T[]; pageInfo: Pagination } => ({
    items,
    pageInfo: pagination,
});

const toDate = (value: unknown): Date => {
    const date = value instanceof Date ? value : typeof value === "string" || typeof value === "number" ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) throw new GraphQLError("DateTime must be an ISO-8601 date string");
    return date;
};

export const DateTimeScalar = new GraphQLScalarType({
    name: "DateTime",
    description: "An ISO-8601 date-time string in UTC",
    coerceOutputValue: (value) => toDate(value).toISOString(),
    coerceInputValue: (value) => {
        if (typeof value !== "string") throw new GraphQLError("DateTime must be an ISO-8601 date string");
        return toDate(value);
    },
    coerceInputLiteral: (ast) => {
        if (ast.kind !== Kind.STRING) throw new GraphQLError("DateTime must be an ISO-8601 date string");
        return toDate(ast.value);
    },
});

export const commonTypeDefs = /* GraphQL */ `
    scalar DateTime

    type PageInfo {
        page: Int!
        limit: Int!
        total: Int!
        totalPages: Int!
        hasNextPage: Boolean!
    }

    enum MediaKind {
        IMAGE
        VIDEO
    }

    type Query
    type Mutation
`;

export const commonResolvers: Resolvers = {
    DateTime: DateTimeScalar,
    MediaKind: { IMAGE: "image", VIDEO: "video" },
};
