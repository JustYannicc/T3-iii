/**
 * What iii's `gitlab` worker answers, read through the `glab` decoders. The worker keeps GitLab's
 * own REST field names, so each row decodes exactly as a `glab api` row of the same endpoint.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  ManagedForgeReadError,
  type ManagedForgeBounds,
  type ManagedForgeReadFunction,
  type ManagedForgeReads,
} from "@t3tools/source-control-core/server/managedForgeReads";

export interface GitLabManagedReadsOptions {
  readonly reads: ManagedForgeReads;
  readonly bounds: ManagedForgeBounds;
}

/**
 * The page after the one answered, as GitLab's `link` header named it; null on the last page.
 * Optional in the worker's contract, so a reader without it falls back to `followingPage`.
 */
const NextPage = Schema.optional(Schema.NullOr(Schema.Int));
export const IssueRows = Schema.Struct({
  issues: Schema.Array(Schema.Unknown),
  next_page: NextPage,
});
export const NoteRows = Schema.Struct({ notes: Schema.Array(Schema.Unknown), next_page: NextPage });
export const MergeRequestRows = Schema.Struct({
  merge_requests: Schema.Array(Schema.Unknown),
  next_page: NextPage,
});
export const DiffRows = Schema.Struct({ diffs: Schema.Array(Schema.Unknown), next_page: NextPage });
export const CommitRows = Schema.Struct({
  commits: Schema.Array(Schema.Unknown),
  next_page: NextPage,
});
export const DiscussionRows = Schema.Struct({
  discussions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      individual_note: Schema.Boolean,
      notes: Schema.Array(Schema.Unknown),
    }),
  ),
  next_page: NextPage,
});
const MergeStatus = Schema.Struct({
  detailed_merge_status: Schema.optional(Schema.String),
});

/**
 * The worker's note `position` drops GitLab's `position_type`, which the `glab` decoder places a
 * thread by. A position on a line is a text note; one without a line is on the file as a whole.
 */
export function withPositionType(note: unknown): unknown {
  if (typeof note !== "object" || note === null || !("position" in note)) return note;
  const position = note.position;
  if (typeof position !== "object" || position === null || "position_type" in position) {
    return note;
  }
  const onLine =
    ("new_line" in position && typeof position.new_line === "number") ||
    ("old_line" in position && typeof position.old_line === "number");
  return { ...note, position: { ...position, position_type: onLine ? "text" : "file" } };
}

export const Viewer = Schema.Struct({ username: Schema.String });

/** Re-reads a worker value through a `glab` decoder; a value it cannot read is a failed read. */
export function viaGlabDecoder<A>(
  functionId: ManagedForgeReadFunction,
  value: unknown,
  decode: (raw: string) => Result.Result<A, unknown>,
): Effect.Effect<A, ManagedForgeReadError> {
  const decoded = decode(JSON.stringify(value));
  return Result.isSuccess(decoded)
    ? Effect.succeed(decoded.success)
    : Effect.fail(
        new ManagedForgeReadError({ functionId, reason: "failed", cause: decoded.failure }),
      );
}

/** A page cursor these readers handed out, or null for anything they could not have. */
export function parsePage(cursor: string | undefined): number | null {
  if (cursor === undefined) return 1;
  return /^[1-9]\d{0,6}$/.test(cursor) ? Number(cursor) : null;
}

export function parseIid(key: string): number | null {
  return /^[1-9]\d{0,9}$/.test(key) ? Number(key) : null;
}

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

export function toCursor(page: number | null): string | null {
  return page === null ? null : String(page);
}

const isEmptyDiff = Schema.is(Schema.Struct({ diff: Schema.Literal("") }));

/**
 * Whether a file may have been sent without its diff. The worker drops `collapsed`, so any empty
 * diff, even on an added or renamed file, cannot be told from one GitLab held back.
 */
export function mayHaveWithheldDiff(diffs: ReadonlyArray<unknown>): boolean {
  return diffs.some(isEmptyDiff);
}

const decodeMergeStatus = Schema.decodeUnknownOption(MergeStatus);

/**
 * The worker drops `merge_status`, which the `glab` decoder reads mergeability from, but keeps
 * `detailed_merge_status`, which says the same for a mergeable one.
 */
export function withDetailedMergeability<
  A extends { readonly mergeability: "mergeable" | "conflicting" | "unknown" },
>(item: A, raw: unknown): A {
  if (item.mergeability !== "unknown") return item;
  const status = Option.getOrUndefined(decodeMergeStatus(raw))?.detailed_merge_status;
  return status?.trim().toLowerCase() === "mergeable"
    ? { ...item, mergeability: "mergeable" }
    : item;
}
