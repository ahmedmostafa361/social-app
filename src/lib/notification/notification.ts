import { FirebaseProvider } from "../../pkg/notification/firebase.js";
import type { INotificationProvider, PushMessage } from "../../pkg/notification/notification.interface.js";
import { logger } from "../../pkg/logger/logger.js";
import { userRepository } from "../../modules/user/repository/user.repository.js";
import { env } from "../config/env.js";
import { runInBackground } from "../utils/background.js";

const createProvider = (): INotificationProvider | null => {
    if (!env.firebase) return null;
    try {
        return new FirebaseProvider(env.firebase);
    } catch (error) {
        logger.error("Firebase initialization failed, push notifications are disabled", {
            error: error instanceof Error ? error.message : String(error),
        });
        return null;
    }
};

const notificationProvider = createProvider();

export const logNotificationStatus = (): void => {
    if (notificationProvider) logger.info("Push notifications enabled (Firebase)");
    else logger.warn("Firebase is not configured, push notifications are disabled");
};

export const notifyUser = async (userId: string, message: PushMessage): Promise<void> => {
    if (!notificationProvider) return;

    const tokens = await userRepository.getPushTokens(userId);
    if (tokens.length === 0) return;

    const result = await notificationProvider.send(tokens, message);
    if (result.invalidTokens.length) {
        await userRepository.removePushTokens(userId, result.invalidTokens);
    }
};

export const notifyUserInBackground = (userId: string, message: PushMessage): void => {
    runInBackground(() => notifyUser(userId, message));
};
