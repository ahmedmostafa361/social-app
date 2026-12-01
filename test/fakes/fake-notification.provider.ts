import type { INotificationProvider, PushMessage, PushResult } from "../../src/pkg/notification/notification.interface.js";

export interface SentPush {
    tokens: string[];
    message: PushMessage;
}

const pushes: SentPush[] = [];
const state = { failNext: 0, invalidTokens: new Set<string>() };

export class FakeNotificationProvider implements INotificationProvider {
    async send(tokens: string[], message: PushMessage): Promise<PushResult> {
        if (state.failNext > 0) {
            state.failNext -= 1;
            throw new Error("fake push failure");
        }
        pushes.push({ tokens: [...tokens], message });
        const invalidTokens = tokens.filter((token) => state.invalidTokens.has(token));
        return {
            successCount: tokens.length - invalidTokens.length,
            failureCount: invalidTokens.length,
            invalidTokens,
        };
    }
}

export const fakePush = {
    get sent(): readonly SentPush[] {
        return pushes;
    },
    failNext(times = 1): void {
        state.failNext = times;
    },
    rejectToken(...tokens: string[]): void {
        for (const token of tokens) state.invalidTokens.add(token);
    },
    reset(): void {
        pushes.length = 0;
        state.failNext = 0;
        state.invalidTokens.clear();
    },
};
