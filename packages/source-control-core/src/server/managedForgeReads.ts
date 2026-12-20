/**
 * Forge reads a managed server makes through a broker that already holds the forge account (iii),
 * in place of a CLI or token T3 holds. The broker is the only way to the forge in this mode: no
 * credential reaches T3, nothing falls back to a direct forge call, and only the read functions
 * listed here can be asked for. How T3 reaches the broker is the implementer's concern.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type {
  IssueCapabilities,
  IssueTrackerKind,
  IssueViewerPermissions,
  PullRequestCapabilities,
  PullRequestViewerPermissions,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { IssueTrackerError } from "./IssueTracker.ts";
import { PullRequestProviderError, type PullRequestProviderApi } from "./PullRequestProvider.ts";

/** Read-only functions of iii's `gitlab` worker, as its contracts declare them. */
const GITLAB_READ_FUNCTIONS = [
  "gitlab::user::view",
  "gitlab::issue::list",
  "gitlab::issue::view",
  "gitlab::issue::notes",
  "gitlab::mr::list",
  "gitlab::mr::view",
  "gitlab::mr::diff",
  "gitlab::mr::discussions",
  "gitlab::mr::commits",
] as const;

/** Read-only functions of iii's stock `github` worker. */
const GITHUB_READ_FUNCTIONS = [
  "github::issue::list",
  "github::issue::view",
  "github::pr::list",
  "github::pr::view",
  "github::pr::diff",
  "github::pr::checks",
] as const;

export type ManagedForgeReadFunction =
  | (typeof GITLAB_READ_FUNCTIONS)[number]
  | (typeof GITHUB_READ_FUNCTIONS)[number];

const READ_FUNCTIONS: ReadonlySet<string> = new Set<string>([
  ...GITLAB_READ_FUNCTIONS,
  ...GITHUB_READ_FUNCTIONS,
]);

/**
 * Classified by whatever reached the broker, from typed failures only: message text never decides
 * a reason. `forbidden` is the broker refusing this client the read, and is terminal; `withheld`
 * is an answer the broker kept back as too large or sensitive, never an empty one.
 */
export class ManagedForgeReadError extends Schema.TaggedError<ManagedForgeReadError>()(
  "ManagedForgeReadError",
  {
    functionId: Schema.String,
    reason: Schema.Literals([
      "unauthenticated",
      "forbidden",
      "not-found",
      "rate-limited",
      "withheld",
      "unavailable",
      "failed",
    ]),
    retryAt: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.functionId} failed: ${this.reason}`;
  }
}

export interface ManagedForgeReads {
  /** Resolves to the function's output value, before any decoding. */
  readonly call: (
    functionId: ManagedForgeReadFunction,
    input: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, ManagedForgeReadError>;
}

/** Refuses, before it is sent, anything outside the read allowlist, whatever the caller's types said. */
export function readOnlyManagedForgeReads(reads: ManagedForgeReads): ManagedForgeReads {
  return {
    call: (functionId, input) =>
      READ_FUNCTIONS.has(functionId)
        ? reads.call(functionId, input)
        : Effect.fail(new ManagedForgeReadError({ functionId, reason: "forbidden" })),
  };
}

/**
 * What one managed client may read, which T3 also enforces itself on top of iii: one host, the
 * account iii pins the client to (always named, since iii's default may sit on another host), and
 * the repositories (`owner/name` or GitLab's full path) named here, compared exactly as iii does.
 */
export interface ManagedForgeBounds {
  readonly host: string;
  readonly account: string;
  readonly repositories: ReadonlyArray<string>;
}

export interface ManagedReadTarget {
  readonly host: string;
  readonly repository?: string;
}

/** Host names compare without case, as DNS does; repositories exactly, as iii does. */
export function withinManagedBounds(
  bounds: ManagedForgeBounds,
  target: ManagedReadTarget,
): boolean {
  if (target.host.trim().toLowerCase() !== bounds.host.trim().toLowerCase()) return false;
  return target.repository === undefined || bounds.repositories.includes(target.repository);
}

/** Reads and decodes one function's output; an answer that does not decode is a failed read. */
function callManagedRead<S extends Schema.Decoder<unknown>>(
  reads: ManagedForgeReads,
  functionId: ManagedForgeReadFunction,
  input: Readonly<Record<string, unknown>>,
  schema: S,
): Effect.Effect<S["Type"], ManagedForgeReadError> {
  // Lazy, so a read refused before it runs never reaches the transport.
  return Effect.suspend(() => reads.call(functionId, input)).pipe(
    Effect.flatMap((value) =>
      Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.mapError(
          (cause) => new ManagedForgeReadError({ functionId, reason: "failed", cause }),
        ),
      ),
    ),
  );
}

/** `callManagedRead` that refuses any target outside `bounds` without sending it. */
export function boundedManagedReads(reads: ManagedForgeReads, bounds: ManagedForgeBounds) {
  const allowed = readOnlyManagedForgeReads(reads);
  return <S extends Schema.Decoder<unknown>>(
    functionId: ManagedForgeReadFunction,
    target: ManagedReadTarget,
    input: Readonly<Record<string, unknown>>,
    schema: S,
  ): Effect.Effect<S["Type"], ManagedForgeReadError> =>
    withinManagedBounds(bounds, target)
      ? callManagedRead(allowed, functionId, input, schema)
      : Effect.fail(new ManagedForgeReadError({ functionId, reason: "forbidden" }));
}

const READ_DETAIL: Record<ManagedForgeReadError["reason"], string> = {
  unauthenticated: "iii has no signed-in account for this host. Connect it in iii and retry.",
  forbidden: "iii does not let T3 Code make this read.",
  "not-found": "Not found, or not visible to the account iii reads with.",
  "rate-limited": "The host is rate limiting reads. Try again shortly.",
  withheld: "This answer was held back as too large or sensitive to show here.",
  unavailable: "iii could not be reached.",
  failed: "The read through iii failed.",
};

export function toPullRequestProviderError(
  provider: SourceControlProviderKind,
  operation: string,
  error: ManagedForgeReadError,
): PullRequestProviderError {
  const reason =
    error.reason === "withheld" || error.reason === "unavailable" ? "failed" : error.reason;
  return new PullRequestProviderError({
    provider,
    operation,
    reason,
    detail: READ_DETAIL[error.reason],
    ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
    cause: error,
  });
}

/** An issue tracker has no `forbidden`: one refused read must not disable the whole tracker. */
export function toIssueTrackerError(
  tracker: IssueTrackerKind,
  operation: string,
  error: ManagedForgeReadError,
): IssueTrackerError {
  const reason =
    error.reason === "unauthenticated" ||
    error.reason === "not-found" ||
    error.reason === "rate-limited"
      ? error.reason
      : "failed";
  return new IssueTrackerError({
    tracker,
    operation,
    reason,
    detail: READ_DETAIL[error.reason],
    ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
    cause: error,
  });
}

export const MANAGED_ISSUE_CAPABILITIES: IssueCapabilities = {
  create: false,
  edit: false,
  comment: false,
  labels: false,
  assignees: false,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: false,
};

export const MANAGED_ISSUE_PERMISSIONS: IssueViewerPermissions = {
  setState: false,
  comment: false,
  edit: false,
  labels: false,
  assignees: false,
};

export const MANAGED_PULL_REQUEST_CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: false,
  actions: [],
  mergeMethods: [],
  search: false,
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false, listCandidates: false },
};

export const MANAGED_PULL_REQUEST_PERMISSIONS: PullRequestViewerPermissions = {
  actions: [],
  comment: false,
  resolve: false,
  verdicts: [],
  requestReviewers: false,
};

type ManagedWrites = Pick<
  PullRequestProviderApi,
  | "runAction"
  | "comment"
  | "submitReview"
  | "listReviewerCandidates"
  | "setReviewerRequest"
  | "replyToThread"
  | "setReaction"
  | "setThreadResolution"
>;

/** Every write a pull request provider must offer, refused: this path cannot write. */
export function managedWritesRefused(provider: SourceControlProviderKind): ManagedWrites {
  const refuse = (operation: string) => () =>
    Effect.fail(
      new PullRequestProviderError({
        provider,
        operation,
        reason: "forbidden",
        detail: "T3 Code only reads this host through iii; make changes on the host itself.",
      }),
    );
  return {
    runAction: refuse("runAction"),
    comment: refuse("comment"),
    submitReview: refuse("submitReview"),
    listReviewerCandidates: refuse("listReviewerCandidates"),
    setReviewerRequest: refuse("setReviewerRequest"),
    replyToThread: refuse("replyToThread"),
    setReaction: refuse("setReaction"),
    setThreadResolution: refuse("setThreadResolution"),
  };
}
