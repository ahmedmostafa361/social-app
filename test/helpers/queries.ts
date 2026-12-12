import mongoose from "mongoose";

export interface QueryCall {
    collection: string;
    method: string;
}

export interface QueryLog {
    total: number;
    byCollection: Record<string, number>;
    calls: QueryCall[];
    count(collection: string, method?: string): number;
}

export async function countQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: QueryLog }> {
    const calls: QueryCall[] = [];
    mongoose.set("debug", (collection: string, method: string) => {
        calls.push({ collection, method });
    });

    let result: T;
    try {
        result = await fn();
    } finally {
        mongoose.set("debug", false);
    }

    const byCollection: Record<string, number> = {};
    for (const call of calls) byCollection[call.collection] = (byCollection[call.collection] ?? 0) + 1;

    return {
        result,
        queries: {
            total: calls.length,
            byCollection,
            calls,
            count: (collection, method) =>
                calls.filter((call) => call.collection === collection && (!method || call.method === method)).length,
        },
    };
}
