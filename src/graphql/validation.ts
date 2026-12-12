import type { z } from "zod";
import { zodToAppError } from "../lib/validation/validation.js";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);

const withoutNulls = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(withoutNulls);
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(
        Object.entries(value).flatMap(([key, item]) => (item === null ? [] : [[key, withoutNulls(item)]]))
    );
};

export function parseArgs<TSchema extends z.ZodType>(schema: TSchema, args: unknown): z.output<TSchema> {
    const result = schema.safeParse(withoutNulls(args ?? {}));
    if (!result.success) throw zodToAppError(result.error);
    return result.data;
}
