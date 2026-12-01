import type { UpdateWithAggregationPipeline } from "mongoose";

export const flooredIncrement = (deltas: Record<string, number | undefined>): UpdateWithAggregationPipeline => {
    const fields = Object.entries(deltas).flatMap(([field, delta]) =>
        delta === undefined ? [] : [[field, { $max: [0, { $add: [{ $ifNull: [`$${field}`, 0] }, delta] }] }] as const]
    );
    return [{ $set: Object.fromEntries(fields) }];
};
