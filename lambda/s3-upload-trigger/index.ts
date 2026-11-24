import type { S3Event } from "aws-lambda";

const API_URL = process.env["API_URL"] ?? "";
const WEBHOOK_SECRET = process.env["UPLOAD_WEBHOOK_SECRET"] ?? "";
const KEY_PREFIX = process.env["S3_KEY_PREFIX"] ?? "social-app";

const decodeKey = (key: string): string => decodeURIComponent(key.replace(/\+/g, " "));

const isProfilePicture = (key: string): boolean => key.startsWith(`${KEY_PREFIX}/users/`) && key.includes("/profile/");

const notifyApi = async (key: string): Promise<void> => {
    const response = await fetch(`${API_URL.replace(/\/$/, "")}/api/users/profile-picture/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webhook-secret": WEBHOOK_SECRET },
        body: JSON.stringify({ key }),
        signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
        throw new Error(`API responded with ${response.status}: ${await response.text()}`);
    }
    console.log(JSON.stringify({ level: "info", message: "Upload processed", key, result: await response.json() }));
};

export const handler = async (event: S3Event): Promise<void> => {
    if (!API_URL || !WEBHOOK_SECRET) throw new Error("API_URL and UPLOAD_WEBHOOK_SECRET must be set");

    const keys = event.Records.filter((record) => record.eventName.startsWith("ObjectCreated"))
        .map((record) => decodeKey(record.s3.object.key))
        .filter(isProfilePicture);

    const results = await Promise.allSettled(keys.map(notifyApi));
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");

    if (failed.length) {
        failed.forEach((item) => console.error(JSON.stringify({ level: "error", message: String(item.reason) })));
        throw new Error(`${failed.length} upload event(s) failed`);
    }
};
