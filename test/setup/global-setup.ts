import crypto from "node:crypto";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import type { TestProject } from "vitest/node";

declare module "vitest" {
    export interface ProvidedContext {
        mongoUri: string;
        runId: string;
    }
}

let replSet: MongoMemoryReplSet | undefined;

export async function setup(project: TestProject): Promise<void> {
    replSet = await MongoMemoryReplSet.create({
        replSet: { count: 1, storageEngine: "wiredTiger" },
    });

    project.provide("mongoUri", replSet.getUri("social-test"));
    project.provide("runId", crypto.randomBytes(4).toString("hex"));
}

export async function teardown(): Promise<void> {
    await replSet?.stop();
}
