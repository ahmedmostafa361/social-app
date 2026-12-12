import type { Types } from "mongoose";

export const pairKeyOf = (first: Types.ObjectId | string, second: Types.ObjectId | string): string =>
    [String(first), String(second)].sort().join(":");
