import { z } from "zod";

export const formBoolean = z.preprocess((value) => {
    if (typeof value !== "string") return value;
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
    return value;
}, z.boolean());

export const formArray = <TItem extends z.ZodType>(item: TItem, max: number) =>
    z.preprocess((value) => {
        if (typeof value !== "string") return value;
        const trimmed = value.trim();
        if (trimmed.startsWith("[")) {
            try {
                return JSON.parse(trimmed) as unknown;
            } catch {
                return value;
            }
        }
        return trimmed ? trimmed.split(",").map((part) => part.trim()) : [];
    }, z.array(item).max(max, `Send at most ${max} items`));
