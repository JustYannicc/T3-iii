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

/**
 * What the connected worker's registered schema offers beyond the oldest contract these readers
 * know. Whatever connects to iii reads it there; absent or false keeps the older behavior.
 */
export interface GitLabWorkerCapabilities {
  /** `issue::notes` takes `sort` and `activity_filter`. */
  readonly noteOrder?: boolean;
  /** `issue::list` and `mr::list` take `order_by` and `sort`. */
  readonly listOrder?: boolean;
  /** `mr::diff` items carry `collapsed` beside `too_large`, null where GitLab sent neither. */
  readonly diffFlags?: boolean;
}

export interface GitLabManagedReadsOptions {
  readonly reads: ManagedForgeReads;
  readonly bounds: ManagedForgeBounds;
  readonly capabilities?: GitLabWorkerCapabilities;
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
const ChangesCount = Schema.Struct({
  changes_count: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeChangesCount = Schema.decodeUnknownOption(ChangesCount);
const RowId = Schema.Struct({ id: Schema.optional(Schema.Union([Schema.String, Schema.Number])) });
const decodeRowId = Schema.decodeUnknownOption(RowId);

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

export function parseIid(key: string): number | null {
  return /^[1-9]\d{0,9}$/.test(key) ? Number(key) : null;
}

const DiffFlags = Schema.Struct({
  diff: Schema.String,
  collapsed: Schema.optional(Schema.NullOr(Schema.Boolean)),
  too_large: Schema.optional(Schema.NullOr(Schema.Boolean)),
});
const isDiffFlags = Schema.is(DiffFlags);

/**
 * Whether a file's diff may be missing content. A true `collapsed` or `too_large` says so even of
 * a diff with lines in it. An empty diff is only complete when the worker can send `collapsed`
 * and both flags say false; otherwise it cannot be told from one GitLab held back.
 */
export function mayHaveWithheldDiff(diffs: ReadonlyArray<unknown>, flagsKnown: boolean): boolean {
  return diffs.some((diff) => {
    if (!isDiffFlags(diff)) return true;
    if (diff.collapsed === true || diff.too_large === true) return true;
    if (diff.diff !== "") return false;
    return !flagsKnown || diff.collapsed == null || diff.too_large == null;
  });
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

/**
 * A merge request's changed-file count where the worker sent one, as the `glab` decoder reads it:
 * GitLab's capped "1000+" counts as 1000. Undefined where the worker sent none.
 */
export function changesCountOf(raw: unknown): number | undefined {
  const count = Option.getOrUndefined(decodeChangesCount(raw))?.changes_count;
  const parsed = Number.parseInt(count?.trim() ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Each row's own `id`, or the whole row where it has none, in the order sent. */
export function rowIds(rows: ReadonlyArray<unknown>): ReadonlyArray<string | number> {
  return rows.map((row) => Option.getOrUndefined(decodeRowId(row))?.id ?? JSON.stringify(row));
}
