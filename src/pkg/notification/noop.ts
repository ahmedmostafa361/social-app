import type { INotificationProvider, PushResult } from "./notification.interface.js";

export class NoopNotificationProvider implements INotificationProvider {
    async send(): Promise<PushResult> {
        return { successCount: 0, failureCount: 0, invalidTokens: [] };
    }
}
