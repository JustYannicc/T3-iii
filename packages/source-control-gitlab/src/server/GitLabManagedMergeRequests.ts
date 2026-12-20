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
  type ProviderListCursor,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";

import { PAGE_SIZE } from "./gitLabIssueJson.ts";
import {
  changesCountOf,
  CommitRows,
  DiffRows,
  DiscussionRows,
  mayHaveWithheldDiff,
  MergeRequestRows,
  rowIds,
  viaGlabDecoder,
  Viewer,
  withDetailedMergeability,
  withPositionType,
  type GitLabManagedReadsOptions,
} from "./gitLabManagedJson.ts";
import {
  encodePageCursor,
  followingPage,
  pageFingerprint,
  parsePageCursor,
  readPages,
  repeatsPage,
} from "./gitLabManagedPaging.ts";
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

/** What tells one diff file from another: its paths, as the worker sent them. */
function pathsOf(diff: unknown): unknown {
  return typeof diff === "object" && diff !== null && "old_path" in diff && "new_path" in diff
    ? [diff.old_path, diff.new_path]
    : diff;
}

interface MergeRequestTarget {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

/**
 * Where a listing reads on, carried in the list cursor's `resumeAfter` as
 * `page.offset.lastPage.fingerprint`: the page and row to start from, and the page just read with
 * its fingerprint, so a later page repeating it is caught.
 */
const RESUME = /^([1-9]\d{0,6})\.(\d{1,3})\.([1-9]\d{0,6})\.([0-9a-f]{8})$/;

interface ListPosition {
  readonly page: number;
  readonly skip: number;
  readonly last: { readonly page: number; readonly fingerprint: string } | null;
}

/**
 * Where to read from. A cursor without a resume token, as an older reader handed out, pages by
 * offset alone, which only holds while every page before is full.
 */
function listPosition(cursor: ProviderListCursor | undefined): ListPosition {
  const resume = RESUME.exec(cursor?.resumeAfter ?? "");
  if (resume !== null) {
    return {
      page: Number(resume[1]),
      skip: Number(resume[2]),
      last: { page: Number(resume[3]), fingerprint: resume[4]! },
    };
  }
  const delivered = cursor?.delivered ?? 0;
  return { page: Math.floor(delivered / PAGE_SIZE) + 1, skip: delivered % PAGE_SIZE, last: null };
}

export function makeGitLabManagedMergeRequests({
  reads,
  bounds,
  capabilities,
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
          Effect.map((detail) => ({
            ...withDetailedMergeability(detail, value),
            changesCount: changesCountOf(value),
          })),
        ),
      ),
    );

  const paged = (input: MergeRequestTarget, page: number) => ({
    ...account,
    project: input.repository,
    iid: input.number,
    page,
    per_page: PAGE_SIZE,
  });

  const discussions = (input: MergeRequestTarget) =>
    readPages(MAX_DISCUSSION_PAGES, (page) =>
      call("gitlab::mr::discussions", input, paged(input, page), DiscussionRows).pipe(
        Effect.map((answer) => ({
          value: answer.discussions,
          ids: answer.discussions.map((discussion) => discussion.id),
          next: followingPage(answer.next_page, page, answer.discussions.length, PAGE_SIZE),
        })),
      ),
    ).pipe(
      Effect.map(({ pages, truncated }) => ({
        rows: pages.flatMap((page) => page.value),
        truncated,
      })),
    );

  const commits = (input: MergeRequestTarget) =>
    readPages(MAX_COMMIT_PAGES, (page) =>
      call("gitlab::mr::commits", input, paged(input, page), CommitRows).pipe(
        Effect.map((answer) => ({
          value: answer.commits,
          ids: rowIds(answer.commits),
          next: followingPage(answer.next_page, page, answer.commits.length, PAGE_SIZE),
        })),
      ),
    ).pipe(
      Effect.map(({ pages, truncated, repeated }) => ({
        rows: pages.flatMap((page) => page.value),
        truncated,
        repeated,
      })),
      Effect.flatMap(({ rows, truncated, repeated }) =>
        // Commits past the cap, or a page repeating the one before, would shorten the history,
        // and nothing can say so: the activity fails instead.
        truncated
          ? Effect.fail(
              new ManagedForgeReadError({
                functionId: "gitlab::mr::commits",
                reason: repeated ? "failed" : "withheld",
              }),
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
        const { page, skip, last } = listPosition(input.cursor);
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
            ...(capabilities?.listOrder === true ? { order_by: "updated_at", sort: "desc" } : {}),
            page,
            per_page: PAGE_SIZE,
          },
          MergeRequestRows,
        );
        const ids = rowIds(answer.merge_requests);
        // Reading on within one page asks for the same page again; only a later page that
        // answers with the same rows is a repeat, and paging stops there, marked truncated.
        if (last !== null && last.page !== page && repeatsPage(ids, last.fingerprint)) {
          return { items: [], truncated: true, cursorAdvance: 0, continues: false };
        }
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
        // Readable rows left on this page are read on from where this slice ended. Once none are,
        // the page is consumed whole, unreadable rows at its end included, and reading goes on
        // at the page the worker names next, which need not follow on or come after a full page.
        const rest = rows.length > kept.length;
        const nextPage = followingPage(
          answer.next_page,
          page,
          answer.merge_requests.length,
          PAGE_SIZE,
        );
        const consumedTo = rest ? kept[kept.length - 1]!.rawIndex + 1 : batch.rawCount;
        // A next page at or before this one would read the same rows again without end, so the
        // listing ends here, marked truncated rather than complete.
        const backwards = !rest && nextPage !== null && nextPage <= page;
        const position = rest
          ? { page, skip: consumedTo }
          : nextPage === null || backwards
            ? null
            : { page: nextPage, skip: 0 };
        const resumeAfter =
          position === null
            ? undefined
            : `${position.page}.${position.skip}.${page}.${pageFingerprint(ids)}`;
        // A position the token cannot hold would fall back to offsets, which stall on short
        // pages, so the listing ends there instead, truncated.
        const resumable = resumeAfter !== undefined && RESUME.test(resumeAfter);
        return {
          items: kept.map((row) =>
            withDetailedMergeability(row.item, answer.merge_requests[row.rawIndex]),
          ),
          truncated: position !== null || backwards,
          // Rows consumed, malformed ones too; never negative where the page shrank since.
          cursorAdvance: Math.max(0, consumedTo - skip),
          continues: resumable,
          ...(resumable ? { resumeAfter } : {}),
        };
      },
      Effect.mapError(fail("listChangeRequests")),
    ),

    getChangeRequest: (input) =>
      mergeRequest(input).pipe(
        Effect.map(({ changesCount: _, ...detail }) => ({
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
          // Absent rather than zero where the worker sent no count.
          ...(detail.changesCount === undefined ? {} : { changedFiles: detail.changesCount }),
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
      const cursor = parsePageCursor(input.cursor);
      if (cursor === null) return Effect.fail(refused("getDiff", "Unknown cursor."));
      const page = cursor.page;
      return call(
        "gitlab::mr::diff",
        input,
        { ...account, project: input.repository, iid: input.number, page, per_page: PAGE_SIZE },
        DiffRows,
      ).pipe(
        Effect.flatMap(({ diffs, next_page }) => {
          const ids = diffs.map((diff) => JSON.stringify(pathsOf(diff)));
          // A later page with the same files would show them twice; it ends the diff, truncated.
          if (repeatsPage(ids, cursor.previous)) {
            return Effect.succeed({ patch: "", truncated: true, nextCursor: null });
          }
          const next = followingPage(next_page, page, diffs.length, PAGE_SIZE);
          return viaGlabDecoder("gitlab::mr::diff", diffs, decodeMergeRequestDiffsJson).pipe(
            Effect.map((patch) => ({
              patch: patch.patch,
              // A file GitLab sent without its diff is missing content, not an unchanged file.
              truncated:
                patch.truncated ||
                patch.withheldPaths.length > 0 ||
                mayHaveWithheldDiff(diffs, capabilities?.diffFlags === true),
              nextCursor: next === null ? null : encodePageCursor("", next, ids),
            })),
          );
        }),
        Effect.mapError(fail("getDiff")),
      );
    },

    ...managedWritesRefused(PROVIDER),
  };
}
