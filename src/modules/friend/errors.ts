import { AppError } from "../../lib/errors/app.error.js";

export const cannotFriendSelf = () =>
    new AppError("You can't send a friend request to yourself", 400, { code: "CANNOT_FRIEND_SELF" });

export const alreadyFriends = () => new AppError("You are already friends", 409, { code: "ALREADY_FRIENDS" });

export const friendRequestExists = () =>
    new AppError("You already sent a friend request to this user", 409, { code: "FRIEND_REQUEST_EXISTS" });

export const friendRequestNotFound = () =>
    new AppError("Friend request not found", 404, { code: "FRIEND_REQUEST_NOT_FOUND" });

export const notFriends = () => new AppError("You are not friends with this user", 404, { code: "NOT_FRIENDS" });

export const friendLimitReached = () =>
    new AppError("The friends limit was reached, the request was kept", 409, { code: "FRIEND_LIMIT_REACHED" });
