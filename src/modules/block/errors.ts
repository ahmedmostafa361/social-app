import { AppError } from "../../lib/errors/app.error.js";

export const youBlockedUser = () =>
    new AppError("You blocked this user. Unblock them first", 403, { code: "YOU_BLOCKED_USER" });
