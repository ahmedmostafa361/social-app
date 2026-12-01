import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { z } from "zod";
import { AppError } from "../errors/app.error.js";
import { zodToAppError } from "./validation.js";

export type InputPart = "body" | "params" | "query";

export type InputSchemas = Partial<Record<InputPart, z.ZodType>>;

export type ValidateMiddleware = RequestHandler & { schemas: InputSchemas };

const PARTS: readonly InputPart[] = ["params", "query", "body"];

export function validate(schemas: InputSchemas): ValidateMiddleware {
    const middleware = (req: Request, _res: Response, next: NextFunction): void => {
        const validated: Record<string, unknown> = { ...req.validated };
        const registered: InputSchemas = { ...req.validatedSchemas };

        for (const part of PARTS) {
            const schema = schemas[part];
            if (!schema) continue;

            const result = schema.safeParse(req[part] ?? {});
            if (!result.success) {
                next(zodToAppError(result.error));
                return;
            }

            validated[part] = result.data;
            registered[part] = schema;
        }

        req.validated = validated;
        req.validatedSchemas = registered;
        next();
    };

    return Object.assign(middleware, { schemas });
}

export function input<TSchema extends z.ZodType>(
    req: Request,
    part: InputPart,
    schema: TSchema
): z.output<TSchema> {
    if (req.validatedSchemas?.[part] !== schema || !req.validated || !(part in req.validated)) {
        throw new AppError("Validation is not wired for this route", 500, { code: "VALIDATION_NOT_WIRED" });
    }
    return req.validated[part] as z.output<TSchema>;
}
