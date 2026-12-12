import { Types } from "mongoose";

export interface Cursor {
    createdAt: Date;
    id: string;
}

export interface CursorPage<T> {
    items: T[];
    nextCursor: string | null;
    hasNextPage: boolean;
}

export const encodeCursor = (createdAt: Date, id: Types.ObjectId | string): string =>
    Buffer.from(JSON.stringify({ t: createdAt.getTime(), id: String(id) })).toString("base64url");

export const decodeCursor = (raw: string): Cursor | null => {
    try {
        const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
        if (typeof parsed !== "object" || parsed === null) return null;
        const { t, id } = parsed as { t?: unknown; id?: unknown };
        if (typeof t !== "number" || !Number.isSafeInteger(t) || t < 0) return null;
        if (typeof id !== "string" || !Types.ObjectId.isValid(id) || id.length !== 24) return null;
        return { createdAt: new Date(t), id };
    } catch {
        return null;
    }
};

export const cursorFilter = (cursor: Cursor | undefined, field = "createdAt"): Record<string, unknown> =>
    cursor
        ? {
              $or: [
                  { [field]: { $lt: cursor.createdAt } },
                  { [field]: cursor.createdAt, _id: { $lt: new Types.ObjectId(cursor.id) } },
              ],
          }
        : {};

const createdAtOf = (row: { createdAt?: Date }): Date => row.createdAt as Date;

export function buildCursorPage<T extends { _id: Types.ObjectId; createdAt: Date }>(rows: T[], limit: number): CursorPage<T>;
export function buildCursorPage<T extends { _id: Types.ObjectId }>(
    rows: T[],
    limit: number,
    dateOf: (row: T) => Date
): CursorPage<T>;
export function buildCursorPage<T extends { _id: Types.ObjectId; createdAt?: Date }>(
    rows: T[],
    limit: number,
    dateOf: (row: T) => Date = createdAtOf
): CursorPage<T> {
    const hasNextPage = rows.length > limit;
    const items = hasNextPage ? rows.slice(0, limit) : rows;
    const last = items.at(-1);
    return { items, nextCursor: hasNextPage && last ? encodeCursor(dateOf(last), last._id) : null, hasNextPage };
}
