import { AppError } from "../../lib/errors/app.error.js";

export const youBlockedUser = () =>
    new AppError("You blocked this user. Unblock them first", 403, { code: "YOU_BLOCKED_USER" });

export const cannotBlockSelf = () => new AppError("You can't block yourself", 400, { code: "CANNOT_BLOCK_SELF" });

export const alreadyBlocked = () => new AppError("You already blocked this user", 409, { code: "ALREADY_BLOCKED" });

export const notBlocked = () => new AppError("You haven't blocked this user", 404, { code: "NOT_BLOCKED" });
