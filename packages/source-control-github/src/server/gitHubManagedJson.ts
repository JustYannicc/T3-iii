/**
 * What iii's stock `github` worker answers: `gh --json` output under `value`, in gh's own field
 * names and enums, as gh documents them for the fields the worker asks for.
 */
import * as Schema from "effect/Schema";
import type {
  IssueState,
  PullRequestActor,
  PullRequestCheckStatus,
  PullRequestLabel,
  PullRequestReviewDecision,
  PullRequestState,
} from "@t3tools/contracts";
import type { TrackerIssueSummary } from "@t3tools/source-control-core/server/IssueTracker";
import type {
  ProviderChangeRequest,
  ProviderCheck,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { trimOptionalString as trimmed } from "@t3tools/source-control-core/server/pullRequestUtils";

import { ISSUE_STATES } from "./gitHubIssueJson.ts";

const Author = Schema.NullOr(
  Schema.Struct({
    login: Schema.String,
    name: Schema.optional(Schema.NullOr(Schema.String)),
    is_bot: Schema.optional(Schema.Boolean),
  }),
);
const Label = Schema.Struct({
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});
const Time = Schema.optional(Schema.NullOr(Schema.String));

const IssueRow = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  state: Schema.String,
  url: Schema.String,
  author: Schema.optional(Author),
  labels: Schema.optional(Schema.Array(Label)),
  assignees: Schema.optional(Schema.Array(Author)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Time,
  stateReason: Schema.optional(Schema.NullOr(Schema.String)),
});
const IssueComment = Schema.Struct({
  id: Schema.optional(Schema.String),
  author: Schema.optional(Author),
  body: Schema.String,
  createdAt: Schema.String,
  url: Schema.optional(Schema.NullOr(Schema.String)),
});
const IssueView = Schema.Struct({
  ...IssueRow.fields,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  comments: Schema.optional(Schema.Array(IssueComment)),
});
const PullRequestRow = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  state: Schema.String,
  url: Schema.String,
  author: Schema.optional(Author),
  headRefName: Schema.String,
  baseRefName: Schema.String,
  isDraft: Schema.optional(Schema.Boolean),
  labels: Schema.optional(Schema.Array(Label)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
const PullRequestView = Schema.Struct({
  ...PullRequestRow.fields,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  mergeable: Schema.optional(Schema.NullOr(Schema.String)),
  reviewDecision: Schema.optional(Schema.NullOr(Schema.String)),
  additions: Schema.optional(Schema.Int),
  deletions: Schema.optional(Schema.Int),
  changedFiles: Schema.optional(Schema.Int),
  mergedAt: Time,
  closedAt: Time,
});
const CheckRow = Schema.Struct({
  bucket: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.String,
  link: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});

export const IssueRows = Schema.Struct({ value: Schema.Array(IssueRow) });
export const IssueAnswer = Schema.Struct({ value: IssueView });
export const PullRequestRows = Schema.Struct({ value: Schema.Array(PullRequestRow) });
export const PullRequestAnswer = Schema.Struct({ value: PullRequestView });
export const CheckRows = Schema.Struct({ value: Schema.Array(CheckRow) });
export const DiffAnswer = Schema.Struct({ diff: Schema.String, truncated: Schema.Boolean });

/** gh writes an unset time as Go's zero time on some fields. */
export function time(value: string | null | undefined): string | null {
  const text = trimmed(value);
  return text === null || text.startsWith("0001-01-01") ? null : text;
}

export function actor(raw: typeof Author.Type | undefined): PullRequestActor | null {
  const login = trimmed(raw?.login);
  return login === null
    ? null
    : {
        login,
        name: trimmed(raw?.name),
        avatarUrl: null,
        ...(raw?.is_bot === true ? { isBot: true } : {}),
      };
}

function labels(
  raw: ReadonlyArray<typeof Label.Type> | undefined,
): ReadonlyArray<PullRequestLabel> {
  return (raw ?? []).flatMap((label) => {
    const name = trimmed(label.name);
    return name === null
      ? []
      : [{ name, color: trimmed(label.color), description: trimmed(label.description) }];
  });
}

function issueState(state: string, reason: string | null | undefined): IssueState {
  if (state.trim().toUpperCase() !== "CLOSED") return ISSUE_STATES[0]!;
  const closeReason = reason?.trim().toLowerCase().replace("_", "-");
  return (
    ISSUE_STATES.find((candidate) => candidate.closeReason === closeReason) ?? {
      category: "closed",
      name: "Closed",
    }
  );
}

export function toIssueSummary(raw: typeof IssueRow.Type): TrackerIssueSummary {
  return {
    key: String(raw.number),
    displayKey: `#${raw.number}`,
    title: raw.title,
    url: raw.url,
    author: actor(raw.author),
    state: issueState(raw.state, raw.stateReason),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    closedAt: time(raw.closedAt),
    assignees: (raw.assignees ?? []).flatMap((user) => actor(user) ?? []),
    labels: labels(raw.labels),
    // `issue::list` carries no comment count.
    commentCount: 0,
  };
}

export function toPullRequestState(raw: {
  readonly state: string;
  readonly mergedAt?: string | null | undefined;
}): PullRequestState {
  const state = raw.state.trim().toUpperCase();
  if (state === "MERGED" || time(raw.mergedAt) !== null) return "merged";
  return state === "CLOSED" ? "closed" : "open";
}

export function toReviewDecision(
  value: string | null | undefined,
): PullRequestReviewDecision | null {
  switch (value?.trim().toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "REVIEW_REQUIRED":
      return "review-required";
    default:
      return null;
  }
}

export function toPullRequest(raw: typeof PullRequestRow.Type): ProviderChangeRequest {
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    author: actor(raw.author),
    headBranch: raw.headRefName,
    baseBranch: raw.baseRefName,
    state: toPullRequestState(raw),
    isDraft: raw.isDraft ?? false,
    mergeability: "unknown",
    // `pr::list` carries no line counts.
    additions: 0,
    deletions: 0,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    reviewRequestLogins: [],
    labels: labels(raw.labels),
  };
}

/** gh's own buckets for a check: pass, fail, pending, skipping, cancel. */
function checkStatus(bucket: string | null | undefined): PullRequestCheckStatus {
  switch (bucket?.trim().toLowerCase()) {
    case "pass":
      return "success";
    case "fail":
      return "failure";
    case "skipping":
      return "skipped";
    case "cancel":
      return "cancelled";
    default:
      return "pending";
  }
}

export function toCheck(raw: typeof CheckRow.Type): ProviderCheck {
  return {
    name: raw.name,
    status: checkStatus(raw.bucket),
    description: trimmed(raw.description),
    url: trimmed(raw.link),
  };
}
