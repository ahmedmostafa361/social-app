import { AppError } from "../../lib/errors/app.error.js";

export const cannotMessageSelf = () =>
    new AppError("You can't send a message to yourself", 400, { code: "CANNOT_MESSAGE_SELF" });

export const clientMessageIdConflict = () =>
    new AppError("This clientMessageId was already used for another conversation", 409, {
        code: "CLIENT_MESSAGE_ID_CONFLICT",
    });
