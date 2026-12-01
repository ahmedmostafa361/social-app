import { AppError } from "../../lib/errors/app.error.js";

export const notificationNotFound = () =>
    new AppError("Notification not found", 404, { code: "NOTIFICATION_NOT_FOUND" });
