import dns from "node:dns";
import mongoose from "mongoose";
import { env } from "../config/env.js";
import { logger } from "../../pkg/logger/logger.js";

if (env.db.url.startsWith("mongodb+srv://")) {
    dns.setServers(["8.8.8.8", "1.1.1.1"]);
}

mongoose.set("strictQuery", true);

let connecting: Promise<typeof mongoose> | null = null;

const databaseName = (url: string): string => {
    const match = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]*)/.exec(url);
    return match?.[1] ? decodeURIComponent(match[1]) : "";
};

const assertSafeDatabase = (): void => {
    if (env.nodeEnv !== "test") return;
    const name = databaseName(env.db.url);
    if (!name.toLowerCase().includes("test")) {
        throw new Error(`Refusing to connect: NODE_ENV=test needs a database name that contains "test" (got "${name}")`);
    }
};

export const TRANSACTIONS_UNSUPPORTED_MESSAGE =
    "MongoDB must run as a replica set or behind mongos: transactions are required. Use Atlas, or start mongod with --replSet and run rs.initiate()";

export const assertTransactionsSupported = (hello: Record<string, unknown>): void => {
    const isReplicaSet = typeof hello.setName === "string" && hello.setName.length > 0;
    const isMongos = hello.msg === "isdbgrid";
    if (!isReplicaSet && !isMongos) throw new Error(TRANSACTIONS_UNSUPPORTED_MESSAGE);
};

const verifyTransactionSupport = async (): Promise<void> => {
    const db = mongoose.connection.db;
    if (!db) throw new Error("MongoDB connection has no database handle");
    assertTransactionsSupported(await db.admin().command({ hello: 1 }));
};

export async function connectDB(): Promise<typeof mongoose> {
    assertSafeDatabase();

    if (mongoose.connection.readyState === 1) return mongoose;

    if (!connecting) {
        connecting = mongoose
            .connect(env.db.url, { serverSelectionTimeoutMS: 10_000 })
            .then(async (connection) => {
                try {
                    await verifyTransactionSupport();
                } catch (error) {
                    logger.error("MongoDB cannot run transactions", {
                        error: error instanceof Error ? error.message : String(error),
                    });
                    process.exit(1);
                }
                logger.info("Connected to MongoDB");
                return connection;
            })
            .catch((error: unknown) => {
                connecting = null;
                const message = error instanceof Error ? error.message : String(error);
                logger.error("MongoDB connection error", { error: message });
                throw error;
            });
    }

    return connecting;
}

export async function disconnectDB(): Promise<void> {
    connecting = null;
    await mongoose.disconnect();
}
