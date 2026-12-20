/**
 * GitLab merge requests read through iii's `gitlab` worker instead of `glab`. Reads only: every
 * write refuses.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SourceControlProviderKind } from "@t3tools/contracts";
import {
  boundedManagedReads,
  MANAGED_PULL_REQUEST_CAPABILITIES,
  MANAGED_PULL_REQUEST_PERMISSIONS,
  managedWritesRefused,
  toPullRequestProviderError,
  withinManagedBounds,
  ManagedForgeReadError,
} from "@t3tools/source-control-core/server/managedForgeReads";
import {
  PullRequestProviderError,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";

import { PAGE_SIZE } from "./gitLabIssueJson.ts";
import {
  CommitRows,
  DiffRows,
  DiscussionRows,
  mayHaveWithheldDiff,
  MergeRequestRows,
  followingPage,
  toCursor,
  parsePage,
  viaGlabDecoder,
  Viewer,
  withDetailedMergeability,
  withPositionType,
  type GitLabManagedReadsOptions,
} from "./gitLabManagedJson.ts";
import {
  decodeCommitsJson,
  decodeDiscussionsJson,
  decodeMergeRequestDetailJson,
  decodeMergeRequestDiffsJson,
  decodeMergeRequestListJson,
  decodeNotesJson,
} from "./gitLabMergeRequestJson.ts";

const PROVIDER = SourceControlProviderKind.make("gitlab");

/** Discussion pages read for one activity view; past them the conversation shows as truncated. */
const MAX_DISCUSSION_PAGES = 5;
/** Commit pages read; a merge request with more fails its activity, having no truncation flag. */
const MAX_COMMIT_PAGES = 20;

interface MergeRequestTarget {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

export function makeGitLabManagedMergeRequests({
  reads,
  bounds,
}: GitLabManagedReadsOptions): PullRequestProviderApi {
  const call = boundedManagedReads(reads, bounds);
  const account = { account: bounds.account };

  const fail = (operation: string) => (error: ManagedForgeReadError) =>
    toPullRequestProviderError(PROVIDER, operation, error);
  const refused = (operation: string, detail: string) =>
    new PullRequestProviderError({ provider: PROVIDER, operation, reason: "failed", detail });

  const mergeRequest = (input: MergeRequestTarget) =>
    call(
      "gitlab::mr::view",
      input,
      { ...account, project: input.repository, iid: input.number },
      Schema.Unknown,
    ).pipe(
      Effect.flatMap((value) =>
        viaGlabDecoder("gitlab::mr::view", value, decodeMergeRequestDetailJson).pipe(
          Effect.map((detail) => withDetailedMergeability(detail, value)),
        ),
      ),
    );

  /** Every page up to the cap, and whether the cap left any unread. */
  const allPages = Effect.fn("GitLabManagedMergeRequests.allPages")(function* <A>(
    maxPages: number,
    read: (
      page: number,
    ) => Effect.Effect<
      { readonly rows: ReadonlyArray<A>; readonly next: number | null },
      ManagedForgeReadError
    >,
  ) {
    const rows: Array<A> = [];
    let page: number | null = 1;
    for (let count = 0; page !== null && count < maxPages; count++) {
      const answer: { readonly rows: ReadonlyArray<A>; readonly next: number | null } =
        yield* read(page);
      rows.push(...answer.rows);
      page = answer.next;
    }
    return { rows, truncated: page !== null };
  });

  const paged = (input: MergeRequestTarget, page: number) => ({
    ...account,
    project: input.repository,
    iid: input.number,
    page,
    per_page: PAGE_SIZE,
  });

  const discussions = (input: MergeRequestTarget) =>
    allPages(MAX_DISCUSSION_PAGES, (page) =>
      call("gitlab::mr::discussions", input, paged(input, page), DiscussionRows).pipe(
        Effect.map((answer) => ({
          rows: answer.discussions,
          next: followingPage(answer.next_page, page, answer.discussions.length, PAGE_SIZE),
        })),
      ),
    );

  const commits = (input: MergeRequestTarget) =>
    allPages(MAX_COMMIT_PAGES, (page) =>
      call("gitlab::mr::commits", input, paged(input, page), CommitRows).pipe(
        Effect.map((answer) => ({
          rows: answer.commits,
          next: followingPage(answer.next_page, page, answer.commits.length, PAGE_SIZE),
        })),
      ),
    ).pipe(
      Effect.flatMap(({ rows, truncated }) =>
        truncated
          ? Effect.fail(
              new ManagedForgeReadError({ functionId: "gitlab::mr::commits", reason: "withheld" }),
            )
          : viaGlabDecoder("gitlab::mr::commits", rows, decodeCommitsJson).pipe(
              // The `glab` decoder skips a commit it cannot date or decode; a worker that sends
              // one must not lose it from the history without a word.
              Effect.filterOrFail(
                (decoded) => decoded.length === rows.length,
                () =>
                  new ManagedForgeReadError({
                    functionId: "gitlab::mr::commits",
                    reason: "failed",
                  }),
              ),
            ),
      ),
    );

  return {
    kind: PROVIDER,
    capabilities: { ...MANAGED_PULL_REQUEST_CAPABILITIES, search: true },
    servesHost: (host) => withinManagedBounds(bounds, { host }),

    getViewer: (input) =>
      input.host === undefined
        ? Effect.fail(refused("getViewer", "A host is required."))
        : call("gitlab::user::view", { host: input.host }, account, Viewer).pipe(
            Effect.map((user) => user.username),
            Effect.mapError(fail("getViewer")),
          ),

    listChangeRequests: Effect.fn("GitLabManagedMergeRequests.listChangeRequests")(
      function* (input) {
        // Offsets, as the `glab` reader pages: the worker filters by no timestamp.
        const delivered = input.cursor?.delivered ?? 0;
        const page = Math.floor(delivered / PAGE_SIZE) + 1;
        const skip = delivered % PAGE_SIZE;
        const text = input.query?.trim() ?? "";
        const answer = yield* call(
          "gitlab::mr::list",
          input,
          {
            ...account,
            project: input.repository,
            state: input.state === "open" ? "opened" : input.state,
            ...(input.involvement === "authored" ? { author: input.viewer } : {}),
            ...(input.involvement === "reviewing" ? { reviewer: input.viewer } : {}),
            ...(text.length === 0 ? {} : { search: text }),
            page,
            per_page: PAGE_SIZE,
          },
          MergeRequestRows,
        );
        const nextPage = followingPage(
          answer.next_page,
          page,
          answer.merge_requests.length,
          PAGE_SIZE,
        );
        const batch = yield* viaGlabDecoder(
          "gitlab::mr::list",
          answer.merge_requests,
          decodeMergeRequestListJson,
        );
        const rows = batch.items.flatMap((item, index) => {
          const rawIndex = batch.rawIndexes[index]!;
          return rawIndex < skip ? [] : [{ item, rawIndex }];
        });
        const kept = rows.slice(0, input.limit);
        // Once no readable row is left on the page, the page is consumed whole, so unreadable
        // rows at its end can neither stall paging nor hide the next page.
        const consumedTo =
          rows.length > kept.length ? kept[kept.length - 1]!.rawIndex + 1 : batch.rawCount;
        const more = consumedTo < batch.rawCount || nextPage !== null;
        return {
          items: kept.map((row) =>
            withDetailedMergeability(row.item, answer.merge_requests[row.rawIndex]),
          ),
          truncated: more,
          // Malformed rows count too, so a skipped row cannot end paging early.
          cursorAdvance: consumedTo - skip,
          continues: more,
          // A slice with no readable row still has a place to resume, which the service needs
          // to page on past it.
          ...(kept.length === 0 && more
            ? { resumeAfter: String(delivered + consumedTo - skip) }
            : {}),
        };
      },
      Effect.mapError(fail("listChangeRequests")),
    ),

    getChangeRequest: (input) =>
      mergeRequest(input).pipe(
        Effect.map((detail) => ({
          ...detail,
          mergeCapabilities: { merge: false, squash: false, rebase: false },
          viewerPermissions: MANAGED_PULL_REQUEST_PERMISSIONS,
          baseComparison: "unknown" as const,
        })),
        Effect.mapError(fail("getChangeRequest")),
      ),

    getChangeRequestSummary: (input) =>
      mergeRequest(input).pipe(
        Effect.map((detail) => ({
          number: detail.number,
          title: detail.title,
          url: detail.url,
          headBranch: detail.headBranch,
          baseBranch: detail.baseBranch,
          state: detail.state,
          isDraft: detail.isDraft,
          closedAt: detail.closedAt,
          mergedAt: detail.mergedAt,
          updatedAt: detail.updatedAt,
          author: detail.author,
          mergeability: detail.mergeability,
          ...(detail.headSha === undefined ? {} : { headSha: detail.headSha }),
        })),
        Effect.mapError(fail("getChangeRequestSummary")),
      ),

    getChangeRequestChecks: (input) =>
      mergeRequest(input).pipe(
        Effect.map(({ state, checks }) => ({ state, checks })),
        Effect.mapError(fail("getChangeRequestChecks")),
      ),

    getChangeRequestActivity: (input) =>
      Effect.all(
        [
          discussions(input),
          // No field says the commits are missing, so a failed read fails the activity rather
          // than showing as a merge request without commits.
          commits(input),
        ],
        { concurrency: 2 },
      ).pipe(
        Effect.flatMap(([{ rows, truncated }, commitList]) =>
          Effect.all([
            viaGlabDecoder(
              "gitlab::mr::discussions",
              rows.flatMap((row) =>
                row.individual_note ? [] : [{ ...row, notes: row.notes.map(withPositionType) }],
              ),
              decodeDiscussionsJson,
            ),
            // A single comment is a discussion of one note, which the notes decoder reads.
            viaGlabDecoder(
              "gitlab::mr::discussions",
              rows.flatMap((row) => (row.individual_note ? row.notes : [])),
              decodeNotesJson,
            ),
          ]).pipe(
            Effect.map(([threads, notes]) => ({
              comments: notes.comments,
              commentCount: notes.comments.length,
              commentsTruncated: truncated,
              reviewThreadsTruncated: truncated,
              reviewThreads: threads.threads.flatMap((thread) =>
                thread.path === null ? [] : [{ ...thread, path: thread.path }],
              ),
              overviewThreads: threads.threads.filter((thread) => thread.path === null),
              commits: commitList,
            })),
          ),
        ),
        Effect.mapError(fail("getChangeRequestActivity")),
      ),

    getViewerPermissions: () => Effect.succeed(MANAGED_PULL_REQUEST_PERMISSIONS),

    getDiff: (input) => {
      if (input.commit !== undefined || input.path !== undefined) {
        return Effect.fail(refused("getDiff", "iii reads only the whole merge request's diff."));
      }
      const page = parsePage(input.cursor);
      if (page === null) return Effect.fail(refused("getDiff", "Unknown cursor."));
      return call(
        "gitlab::mr::diff",
        input,
        { ...account, project: input.repository, iid: input.number, page, per_page: PAGE_SIZE },
        DiffRows,
      ).pipe(
        Effect.flatMap(({ diffs, next_page }) =>
          viaGlabDecoder("gitlab::mr::diff", diffs, decodeMergeRequestDiffsJson).pipe(
            Effect.map((patch) => ({
              patch: patch.patch,
              // A file GitLab sent without its diff is missing content, not an unchanged file.
              truncated:
                patch.truncated || patch.withheldPaths.length > 0 || mayHaveWithheldDiff(diffs),
              nextCursor: toCursor(followingPage(next_page, page, diffs.length, PAGE_SIZE)),
            })),
          ),
        ),
        Effect.mapError(fail("getDiff")),
      );
    },

    ...managedWritesRefused(PROVIDER),
  };
}
