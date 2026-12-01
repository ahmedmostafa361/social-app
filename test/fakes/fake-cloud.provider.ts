import type { Readable } from "node:stream";
import type {
    ICloudProvider,
    StoredObjectInfo,
    UploadObjectInput,
    UploadUrlInput,
} from "../../src/pkg/cloud/cloud.interface.js";

interface StoredObject {
    body: Buffer;
    contentType: string;
}

const objects = new Map<string, StoredObject>();
const uploadUrls: UploadUrlInput[] = [];
const state = { uploadCalls: 0, failUploadAt: new Set<number>() };

const toBuffer = async (body: Buffer | Readable): Promise<Buffer> => {
    if (Buffer.isBuffer(body)) return body;
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    return Buffer.concat(chunks);
};

export class FakeCloudProvider implements ICloudProvider {
    async upload({ key, body, contentType }: UploadObjectInput): Promise<void> {
        state.uploadCalls += 1;
        const call = state.uploadCalls;
        const bytes = await toBuffer(body);
        if (state.failUploadAt.has(call)) throw new Error("fake upload failure");
        objects.set(key, { body: bytes, contentType });
    }

    async createUploadUrl(input: UploadUrlInput): Promise<string> {
        uploadUrls.push(input);
        return `https://fake-s3.test/upload/${input.key}?expires=${input.expiresInSeconds}&signature=fake`;
    }

    async createDownloadUrl(key: string, expiresInSeconds: number, signingDate?: Date): Promise<string> {
        const date = signingDate ? signingDate.toISOString() : "now";
        return `https://fake-s3.test/download/${key}?expires=${expiresInSeconds}&date=${date}&signature=fake`;
    }

    async getObjectInfo(key: string): Promise<StoredObjectInfo | null> {
        const object = objects.get(key);
        return object ? { key, size: object.body.length, contentType: object.contentType } : null;
    }

    async readBytes(key: string, length: number): Promise<Buffer> {
        const object = objects.get(key);
        if (!object) throw new Error(`fake S3: no such key ${key}`);
        return object.body.subarray(0, length);
    }

    async delete(key: string): Promise<void> {
        objects.delete(key);
    }

    async deleteMany(keys: string[]): Promise<void> {
        for (const key of keys) objects.delete(key);
    }
}

export const fakeCloud = {
    keys(): string[] {
        return [...objects.keys()].sort();
    },
    keysUnder(prefix: string): string[] {
        return this.keys().filter((key) => key.startsWith(prefix));
    },
    has(key: string): boolean {
        return objects.has(key);
    },
    get(key: string): StoredObject | undefined {
        return objects.get(key);
    },
    put(key: string, body: Buffer, contentType: string): void {
        objects.set(key, { body, contentType });
    },
    get uploadUrlRequests(): readonly UploadUrlInput[] {
        return uploadUrls;
    },
    failUploadNumber(...calls: number[]): void {
        state.failUploadAt = new Set(calls.map((call) => state.uploadCalls + call));
    },
    reset(): void {
        objects.clear();
        uploadUrls.length = 0;
        state.uploadCalls = 0;
        state.failUploadAt = new Set();
    },
};
