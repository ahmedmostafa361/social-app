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
]);
const AMBIGUOUS_CODE = "messaging/invalid-argument";

export interface SendOutcome {
    success: boolean;
    error?: { code: string } | undefined;
}

export const collectInvalidTokens = (batch: string[], outcomes: SendOutcome[]): string[] => {
    const othersSucceeded = outcomes.some((item) => item.success);
    const invalid: string[] = [];
    outcomes.forEach((item, index) => {
        const token = batch[index];
        const code = item.error?.code;
        if (item.success || !token || !code) return;
        if (INVALID_TOKEN_CODES.has(code) || (code === AMBIGUOUS_CODE && othersSucceeded)) invalid.push(token);
    });
    return invalid;
};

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
            result.invalidTokens.push(...collectInvalidTokens(batch, response.responses));
        }

        return result;
    }
}
