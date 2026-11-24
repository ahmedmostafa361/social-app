import { cert, getApps, initializeApp, type App } from "firebase-admin/app";
import { getMessaging, type Messaging } from "firebase-admin/messaging";
import type { INotificationProvider, PushMessage, PushResult } from "./notification.interface.js";

export interface FirebaseConfig {
    projectId: string;
    clientEmail: string;
    privateKey: string;
}

const APP_NAME = "social-app";
const MULTICAST_LIMIT = 500;
const INVALID_TOKEN_CODES = new Set([
    "messaging/registration-token-not-registered",
    "messaging/invalid-registration-token",
    "messaging/invalid-argument",
]);

export class FirebaseProvider implements INotificationProvider {
    private readonly messaging: Messaging;

    constructor(config: FirebaseConfig) {
        const existing = getApps().find((app) => app.name === APP_NAME);
        const app: App =
            existing ??
            initializeApp(
                {
                    credential: cert({
                        projectId: config.projectId,
                        clientEmail: config.clientEmail,
                        privateKey: config.privateKey,
                    }),
                    projectId: config.projectId,
                },
                APP_NAME
            );
        this.messaging = getMessaging(app);
    }

    async send(tokens: string[], message: PushMessage): Promise<PushResult> {
        const result: PushResult = { successCount: 0, failureCount: 0, invalidTokens: [] };
        const unique = [...new Set(tokens)];

        for (let start = 0; start < unique.length; start += MULTICAST_LIMIT) {
            const batch = unique.slice(start, start + MULTICAST_LIMIT);
            const response = await this.messaging.sendEachForMulticast({
                tokens: batch,
                notification: {
                    title: message.title,
                    body: message.body,
                    ...(message.imageUrl ? { imageUrl: message.imageUrl } : {}),
                },
                data: message.data ?? {},
                android: { priority: "high" },
                apns: { payload: { aps: { sound: "default" } } },
            });

            result.successCount += response.successCount;
            result.failureCount += response.failureCount;
            response.responses.forEach((item, index) => {
                const token = batch[index];
                if (!item.success && token && item.error && INVALID_TOKEN_CODES.has(item.error.code)) {
                    result.invalidTokens.push(token);
                }
            });
        }

        return result;
    }
}
