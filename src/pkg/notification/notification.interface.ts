export interface PushMessage {
    title: string;
    body: string;
    data?: Record<string, string>;
    imageUrl?: string;
}

export interface PushResult {
    successCount: number;
    failureCount: number;
    invalidTokens: string[];
}

export interface INotificationProvider {
    send(tokens: string[], message: PushMessage): Promise<PushResult>;
}
