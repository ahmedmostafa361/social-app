import { z } from "zod";
import { cursorPaginationSchema, objectIdSchema } from "../../../lib/validation/validation.js";

export const listNotificationsSchema = cursorPaginationSchema;

export const notificationParamsSchema = z.object({
    notificationId: objectIdSchema("notification id"),
});

export const notificationIdArgsSchema = z.object({
    id: objectIdSchema("notification id"),
});

export type ListNotificationsDto = z.output<typeof listNotificationsSchema>;
