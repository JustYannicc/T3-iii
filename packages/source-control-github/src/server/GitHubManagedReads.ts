/**
 * GitHub issues and pull requests read through iii's stock `github` worker instead of T3's own
 * credential. Reads only: every write refuses, and a read the worker lacks (who the account is, a
 * pull request's conversation) fails rather than answering empty.
 */
import * as Effect from "effect/Effect";
import { IssueTrackerKind, SourceControlProviderKind } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import {
  boundedManagedReads,
  MANAGED_ISSUE_CAPABILITIES,
  MANAGED_ISSUE_PERMISSIONS,
  MANAGED_PULL_REQUEST_CAPABILITIES,
  MANAGED_PULL_REQUEST_PERMISSIONS,
  managedWritesRefused,
  toIssueTrackerError,
  toPullRequestProviderError,
  withinManagedBounds,
  type ManagedForgeBounds,
  ManagedForgeReadError,
  type ManagedForgeReads,
} from "@t3tools/source-control-core/server/managedForgeReads";
import {
  PullRequestProviderError,
  type ProviderCheck,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { trimOptionalString as trimmed } from "@t3tools/source-control-core/server/pullRequestUtils";

import { ISSUE_STATES } from "./gitHubIssueJson.ts";
import {
  actor,
  CheckRows,
  DiffAnswer,
  IssueAnswer,
  IssueRows,
  PullRequestAnswer,
  PullRequestRows,
  time,
  toCheck,
  toIssueSummary,
  toPullRequest,
  toPullRequestState,
  toReviewDecision,
} from "./gitHubManagedJson.ts";
import { toMergeability } from "./gitHubPullRequestJson.ts";

const TRACKER = IssueTrackerKind.make("github");
const PROVIDER = SourceControlProviderKind.make("github");

/** gh pages internally up to its `limit`; past this a listing stops rather than reading on. */
const MAX_LISTED = 1000;

const VIEWER_UNREAD = "iii's GitHub reads do not say which account they read as.";

/** Checks that cannot be read stand as a placeholder, never as none. */
const CHECKS_UNREAD: ReadonlyArray<ProviderCheck> = [
  {
    name: "Checks unavailable",
    status: "pending",
    description: "iii could not read this pull request's checks.",
    url: null,
    placeholder: true,
  },
];

export interface GitHubManagedReadsOptions {
  readonly reads: ManagedForgeReads;
  readonly bounds: ManagedForgeBounds;
}

interface PullRequestTarget {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

/** The stock worker runs gh against github.com alone, whatever host a repository names. */
const GITHUB_COM = "github.com";

/**
 * A page past `offset`, read as gh's first `offset + limit + 1` rows. `capped` means gh stopped at
 * `MAX_LISTED`, so whether rows follow is unknown rather than no.
 */
function slicePage<A>(rows: ReadonlyArray<A>, offset: number, limit: number) {
  return {
    items: rows.slice(offset, offset + limit),
    continues: rows.length > offset + limit,
    capped: offset + limit + 1 > MAX_LISTED && rows.length >= MAX_LISTED,
  };
}

/** Reads only for a github.com bound; any other host is refused before it reaches iii. */
function gitHubComReads(reads: ManagedForgeReads, bounds: ManagedForgeBounds): ManagedForgeReads {
  return bounds.host.trim().toLowerCase() === GITHUB_COM
    ? reads
    : {
        call: (functionId) =>
          Effect.fail(new ManagedForgeReadError({ functionId, reason: "forbidden" })),
      };
}

function servesGitHubCom(bounds: ManagedForgeBounds, host: string): boolean {
  return host.trim().toLowerCase() === GITHUB_COM && withinManagedBounds(bounds, { host });
}

export function makeGitHubManagedIssues({
  reads,
  bounds,
}: GitHubManagedReadsOptions): IssueTrackerApi {
  const call = boundedManagedReads(gitHubComReads(reads, bounds), bounds);
  const fail = (operation: string) => (error: ManagedForgeReadError) =>
    toIssueTrackerError(TRACKER, operation, error);
  const refused = (operation: string, reason: "not-found" | "failed", detail: string) =>
    new IssueTrackerError({ tracker: TRACKER, operation, reason, detail });

  return {
    kind: TRACKER,
    // Free text stays unsent until iii confirms it cannot widen a read past its repository.
    capabilities: MANAGED_ISSUE_CAPABILITIES,

    getViewer: () => Effect.fail(refused("getViewer", "failed", VIEWER_UNREAD)),

    listIssues: Effect.fn("GitHubManagedIssues.listIssues")(function* (input) {
      const offset = input.cursor === undefined ? 0 : Number(input.cursor);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        return yield* refused("listIssues", "not-found", "Unknown cursor.");
      }
      if (input.involvement === "mentioned") {
        return yield* refused(
          "listIssues",
          "failed",
          "iii cannot list the issues that mention you.",
        );
      }
      const limit = Math.max(1, input.limit);
      const read = Math.min(offset + limit + 1, MAX_LISTED);
      const { value } = yield* call(
        "github::issue::list",
        { host: input.host, repository: input.scope },
        {
          repo: input.scope,
          state: input.state,
          limit: read,
          ...(input.involvement === "authored" ? { author: input.viewer } : {}),
          ...(input.assignee !== undefined
            ? { assignee: input.assignee }
            : input.involvement === "assigned"
              ? { assignee: input.viewer }
              : {}),
          ...(input.labels === undefined || input.labels.length === 0
            ? {}
            : { labels: input.labels }),
        },
        IssueRows,
      ).pipe(Effect.mapError(fail("listIssues")));
      const page = slicePage(value, offset, limit);
      if (page.capped && !page.continues) {
        return yield* refused(
          "listIssues",
          "failed",
          `iii lists at most the first ${MAX_LISTED} issues; open the rest on GitHub.`,
        );
      }
      return {
        items: page.items.map(toIssueSummary),
        nextCursor: page.continues ? String(offset + limit) : null,
      };
    }),

    getIssue: Effect.fn("GitHubManagedIssues.getIssue")(function* (input) {
      if (!/^[1-9]\d{0,9}$/.test(input.key)) {
        return yield* refused("getIssue", "not-found", "No such issue.");
      }
      const { value } = yield* call(
        "github::issue::view",
        { host: input.host, repository: input.scope },
        { repo: input.scope, number: Number(input.key) },
        IssueAnswer,
      ).pipe(Effect.mapError(fail("getIssue")));
      return {
        ...toIssueSummary(value),
        commentCount: value.comments?.length ?? 0,
        body: value.body ?? "",
        viewer: null,
        viewerPermissions: MANAGED_ISSUE_PERMISSIONS,
        states: ISSUE_STATES,
        comments: (value.comments ?? []).map((comment, index) => ({
          id: trimmed(comment.id) ?? `${value.number}-${index}`,
          author: actor(comment.author),
          body: comment.body,
          createdAt: comment.createdAt,
          url: trimmed(comment.url),
        })),
        commentsCursor: null,
        ...(value.comments === undefined ? { commentsUnavailable: true } : {}),
        events: [],
        linkedPullRequests: [],
      };
    }),

    // `getIssue` hands out no cursor, so nothing can ask for a page past it.
    getComments: () => Effect.fail(refused("getComments", "not-found", "Unknown cursor.")),
  };
}

export function makeGitHubManagedPullRequests({
  reads,
  bounds,
}: GitHubManagedReadsOptions): PullRequestProviderApi {
  const call = boundedManagedReads(gitHubComReads(reads, bounds), bounds);
  const fail = (operation: string) => (error: ManagedForgeReadError) =>
    toPullRequestProviderError(PROVIDER, operation, error);
  const refused = (operation: string, detail: string) =>
    new PullRequestProviderError({ provider: PROVIDER, operation, reason: "failed", detail });

  const view = (input: PullRequestTarget) =>
    call(
      "github::pr::view",
      input,
      { repo: input.repository, number: input.number },
      PullRequestAnswer,
    ).pipe(Effect.map(({ value }) => value));

  const checks = (input: PullRequestTarget) =>
    call(
      "github::pr::checks",
      input,
      { repo: input.repository, number: input.number },
      CheckRows,
    ).pipe(Effect.map(({ value }) => value.map(toCheck)));

  return {
    kind: PROVIDER,
    capabilities: MANAGED_PULL_REQUEST_CAPABILITIES,
    servesHost: (host) => servesGitHubCom(bounds, host),

    getViewer: () => Effect.fail(refused("getViewer", VIEWER_UNREAD)),

    listChangeRequests: Effect.fn("GitHubManagedPullRequests.listChangeRequests")(
      function* (input) {
        if (input.involvement === "reviewing") {
          return yield* refused(
            "listChangeRequests",
            "iii cannot list the pull requests you are asked to review.",
          );
        }
        const offset = input.cursor?.delivered ?? 0;
        const read = Math.min(offset + input.limit + 1, MAX_LISTED);
        const { value } = yield* call(
          "github::pr::list",
          input,
          {
            repo: input.repository,
            state: input.state,
            limit: read,
            ...(input.involvement === "authored" ? { author: input.viewer } : {}),
          },
          PullRequestRows,
        ).pipe(Effect.mapError(fail("listChangeRequests")));
        const page = slicePage(value, offset, input.limit);
        return {
          items: page.items.map(toPullRequest),
          truncated: page.continues || page.capped,
          cursorAdvance: page.items.length,
          continues: page.continues,
        };
      },
    ),

    getChangeRequest: (input) =>
      Effect.all([view(input), checks(input).pipe(Effect.orElseSucceed(() => CHECKS_UNREAD))], {
        concurrency: 2,
      }).pipe(
        Effect.map(([raw, checkRows]) => ({
          ...toPullRequest(raw),
          mergeability: toMergeability(raw.mergeable),
          reviewDecision: toReviewDecision(raw.reviewDecision),
          additions: raw.additions ?? 0,
          deletions: raw.deletions ?? 0,
          body: raw.body ?? "",
          changedFiles: raw.changedFiles ?? 0,
          mergedAt: time(raw.mergedAt),
          closedAt: time(raw.closedAt),
          reviewers: [],
          checks: checkRows,
          mergeCapabilities: { merge: false, squash: false, rebase: false },
          viewerPermissions: MANAGED_PULL_REQUEST_PERMISSIONS,
          baseComparison: "unknown" as const,
        })),
        Effect.mapError(fail("getChangeRequest")),
      ),

    getChangeRequestSummary: (input) =>
      view(input).pipe(
        Effect.map((raw) => ({
          number: raw.number,
          title: raw.title,
          url: raw.url,
          headBranch: raw.headRefName,
          baseBranch: raw.baseRefName,
          state: toPullRequestState(raw),
          isDraft: raw.isDraft ?? false,
          closedAt: time(raw.closedAt),
          mergedAt: time(raw.mergedAt),
          updatedAt: raw.updatedAt,
          author: actor(raw.author),
          mergeability: toMergeability(raw.mergeable),
          reviewDecision: toReviewDecision(raw.reviewDecision),
          ...(raw.additions === undefined ? {} : { additions: raw.additions }),
          ...(raw.deletions === undefined ? {} : { deletions: raw.deletions }),
          ...(raw.changedFiles === undefined ? {} : { changedFiles: raw.changedFiles }),
        })),
        Effect.mapError(fail("getChangeRequestSummary")),
      ),

    getChangeRequestChecks: (input) =>
      Effect.all([view(input), checks(input)], { concurrency: 2 }).pipe(
        Effect.map(([raw, checkRows]) => ({ state: toPullRequestState(raw), checks: checkRows })),
        Effect.mapError(fail("getChangeRequestChecks")),
      ),

    getChangeRequestActivity: () =>
      Effect.fail(
        refused(
          "getChangeRequestActivity",
          "iii's GitHub reads do not include a pull request's conversation, reviews or commits.",
        ),
      ),

    getViewerPermissions: () => Effect.succeed(MANAGED_PULL_REQUEST_PERMISSIONS),

    getDiff: (input) => {
      if (input.commit !== undefined || input.path !== undefined || input.cursor !== undefined) {
        return Effect.fail(refused("getDiff", "iii reads only the whole pull request's diff."));
      }
      return call(
        "github::pr::diff",
        input,
        { repo: input.repository, number: input.number },
        DiffAnswer,
      ).pipe(
        Effect.map(({ diff, truncated }) => ({ patch: diff, truncated, nextCursor: null })),
        Effect.mapError(fail("getDiff")),
      );
    },

    ...managedWritesRefused(PROVIDER),
  };
}
