/**
 * How the managed GitLab readers page: by the worker's page numbers, guarded against a server
 * that answers a later page with the rows of the one before. What the guard remembers travels in
 * the cursor, as a fingerprint of the page before, so nothing is kept between requests.
 */
import * as Effect from "effect/Effect";

/** The worker's `next_page`, or, where it sent none, the next page only after a full one. */
export function followingPage(
  nextPage: number | null | undefined,
  page: number,
  rowCount: number,
  perPage: number,
): number | null {
  if (nextPage !== undefined) return nextPage;
  return rowCount >= perPage ? page + 1 : null;
}

/** FNV-1a over a page's ordered row ids: equal only for the same rows in the same order. */
export function pageFingerprint(ids: ReadonlyArray<string | number>): string {
  let hash = 0x811c9dc5;
  for (const character of ids.join("\u0000")) {
    hash ^= character.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * A page that repeats the one before it. `minRows` is how many rows a match needs to count: an
 * empty page repeats nothing, and where the caller sizes the page, a small one can match its
 * neighbour just because the list moved between two reads.
 */
export function repeatsPage(
  ids: ReadonlyArray<string | number>,
  previous: string | null | undefined,
  minRows = 1,
): boolean {
  return ids.length >= minRows && previous != null && pageFingerprint(ids) === previous;
}

export interface PageCursor {
  readonly page: number;
  /** The fingerprint of the page read before this one, where the cursor carries it. */
  readonly previous: string | null;
}

export function encodePageCursor(
  prefix: string,
  page: number,
  previousIds: ReadonlyArray<string | number>,
): string {
  return `${prefix}${page}.${pageFingerprint(previousIds)}`;
}

/** A cursor these readers handed out, or null for anything they could not have. */
export function parsePageCursor(cursor: string | undefined, prefix = ""): PageCursor | null {
  if (cursor === undefined) return { page: 1, previous: null };
  const match = new RegExp(`^${prefix}([1-9]\\d{0,6})(?:\\.([0-9a-f]{8}))?$`).exec(cursor);
  return match === null ? null : { page: Number(match[1]), previous: match[2] ?? null };
}

export interface ReadPage<A> {
  readonly value: A;
  /** The page's row ids in the order the worker sent them. */
  readonly ids: ReadonlyArray<string | number>;
  readonly next: number | null;
}

export interface ReadPages<A> {
  readonly pages: ReadonlyArray<{
    readonly page: number;
    readonly value: A;
    readonly ids: ReadonlyArray<string | number>;
  }>;
  /** The cap left pages unread, or a page repeated the one before and ended the walk there. */
  readonly truncated: boolean;
  readonly repeated: boolean;
}

/** Every page from the first up to `maxPages`. */
export const readPages = Effect.fn("GitLabManagedPaging.readPages")(function* <A, E>(
  maxPages: number,
  read: (page: number) => Effect.Effect<ReadPage<A>, E>,
) {
  const pages: Array<ReadPages<A>["pages"][number]> = [];
  let previous: string | null = null;
  let page: number | null = 1;
  for (let count = 0; page !== null && count < maxPages; count++) {
    const answer: ReadPage<A> = yield* read(page);
    if (repeatsPage(answer.ids, previous)) {
      return { pages, truncated: true, repeated: true } satisfies ReadPages<A>;
    }
    previous = pageFingerprint(answer.ids);
    pages.push({ page, value: answer.value, ids: answer.ids });
    page = answer.next;
  }
  return { pages, truncated: page !== null, repeated: false } satisfies ReadPages<A>;
});
