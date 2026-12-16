import { ValidationError } from "./errors";

export interface CursorPayload {
  id: string;
  sortValue: string | number;
}

export interface CursorPage<T> {
  items: T[];
  pageInfo: {
    limit: number;
    hasNextPage: boolean;
    nextCursor: string | null;
  };
}

export interface OffsetPage<T> {
  items: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPrevPage: boolean;
  };
}

/**
 * Encodes a cursor payload as URL-safe Base64.
 * Used for high-write feeds (orders, reviews, chat, audit logs) where OFFSET drifts.
 */
export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): CursorPayload {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as Partial<CursorPayload>;
    if (!parsed || typeof parsed.id !== "string" || parsed.sortValue === undefined) {
      throw new Error("Invalid cursor shape");
    }
    return { id: parsed.id, sortValue: parsed.sortValue };
  } catch {
    throw new ValidationError("Invalid pagination cursor");
  }
}

/**
 * Pass rows fetched with `limit + 1`. If `rows.length > limit`, trims the extra row
 * and computes `nextCursor` from the last returned item.
 */
export function buildCursorPage<T>(
  rows: T[],
  limit: number,
  cursorExtractor: (item: T) => CursorPayload
): CursorPage<T> {
  const safeLimit = Math.min(Math.max(1, limit), 100);
  const hasNextPage = rows.length > safeLimit;
  const items = hasNextPage ? rows.slice(0, safeLimit) : rows;
  const lastItem = items[items.length - 1];

  return {
    items,
    pageInfo: {
      limit: safeLimit,
      hasNextPage,
      nextCursor: hasNextPage && lastItem ? encodeCursor(cursorExtractor(lastItem)) : null,
    },
  };
}

export function buildOffsetPage<T>(items: T[], page: number, limit: number, total: number): OffsetPage<T> {
  const safePage = Math.max(1, page);
  const safeLimit = Math.min(Math.max(1, limit), 100);
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
      hasNextPage: safePage < totalPages,
      hasPrevPage: safePage > 1,
    },
  };
}
