import type supertest from "supertest";
import { expect } from "vitest";
import type { ApiResponse } from "./app.js";
import type { TestUser } from "./users.js";

export const GRAPHQL_RESPONSE_JSON = "application/graphql-response+json";

export interface GqlError {
    message: string;
    path?: (string | number)[];
    locations?: { line: number; column: number }[];
    extensions: { code: string; status: number; details?: Record<string, any>; correlationId: string };
}

export interface GqlOptions {
    accept?: string;
    headers?: Record<string, string>;
}

type Agent = ReturnType<typeof supertest>;

export async function gql(
    request: Agent,
    query: string,
    variables?: Record<string, unknown>,
    user?: TestUser | null,
    options: GqlOptions = {}
): Promise<ApiResponse> {
    const req = request
        .post("/graphql")
        .set("Content-Type", "application/json")
        .set("Accept", options.accept ?? "application/json")
        .set(options.headers ?? {});
    if (user) req.set(user.auth);
    const res = await req.send(JSON.stringify({ query, ...(variables ? { variables } : {}) }));
    return { status: res.status, body: res.body as Record<string, any>, headers: res.headers };
}

export const gqlErrors = (res: ApiResponse): GqlError[] => (res.body["errors"] as GqlError[] | undefined) ?? [];

export function expectGqlError(
    res: ApiResponse,
    code: string,
    options: { http?: number; status?: number; path?: string[] } = {}
): GqlError {
    expect(res.status).toBe(options.http ?? 200);
    const errors = gqlErrors(res);
    expect(errors.map((error) => error.extensions.code)).toContain(code);
    const error = errors.find((item) => item.extensions.code === code) as GqlError;
    if (options.status !== undefined) expect(error.extensions.status).toBe(options.status);
    if (options.path) expect(error.path).toEqual(options.path);
    expect(error.extensions.correlationId).toEqual(expect.any(String));
    return error;
}

export function expectGqlData(res: ApiResponse): Record<string, any> {
    expect(res.status).toBe(200);
    expect(gqlErrors(res)).toEqual([]);
    return res.body["data"] as Record<string, any>;
}
