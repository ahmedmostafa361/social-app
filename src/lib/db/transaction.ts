import mongoose, { type ClientSession } from "mongoose";

export async function runInTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = await mongoose.startSession();
    try {
        let result: T | undefined;
        await session.withTransaction(async () => {
            result = await work(session);
        });
        return result as T;
    } finally {
        await session.endSession();
    }
}
