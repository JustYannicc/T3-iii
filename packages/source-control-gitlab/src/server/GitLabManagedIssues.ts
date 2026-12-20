/**
 * GitLab issues read through iii's `gitlab` worker instead of `glab`. Reads only; the worker reads
 * no label or state events and no linked merge requests, so those stay off in the capabilities.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { IssueTrackerKind, type IssueComment } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import {
  boundedManagedReads,
  MANAGED_ISSUE_CAPABILITIES,
  MANAGED_ISSUE_PERMISSIONS,
  toIssueTrackerError,
  type ManagedForgeReadError,
} from "@t3tools/source-control-core/server/managedForgeReads";

import {
  decodeIssueDetailListJson,
  decodeIssueListJson,
  decodeIssueNotesJson,
  ISSUE_STATES,
  PAGE_SIZE,
} from "./gitLabIssueJson.ts";
import {
  IssueRows,
  followingPage,
  toCursor,
  NoteRows,
  parseIid,
  parsePage,
  viaGlabDecoder,
  Viewer,
  type GitLabManagedReadsOptions,
} from "./gitLabManagedJson.ts";

const TRACKER = IssueTrackerKind.make("gitlab");

/** Note pages walked to reach an issue's newest comments. */
const MAX_NOTE_PAGES = 20;

export function makeGitLabManagedIssues({
  reads,
  bounds,
}: GitLabManagedReadsOptions): IssueTrackerApi {
  const call = boundedManagedReads(reads, bounds);
  const account = { account: bounds.account };

  const fail = (operation: string) => (error: ManagedForgeReadError) =>
    toIssueTrackerError(TRACKER, operation, error);
  const refused = (operation: string, reason: "not-found" | "failed", detail: string) =>
    new IssueTrackerError({ tracker: TRACKER, operation, reason, detail });

  const notesPage = (input: {
    readonly host: string;
    readonly scope: string;
    readonly iid: number;
    readonly page: number;
  }) =>
    call(
      "gitlab::issue::notes",
      { host: input.host, repository: input.scope },
      { ...account, project: input.scope, iid: input.iid, page: input.page, per_page: PAGE_SIZE },
      NoteRows,
    ).pipe(
      Effect.flatMap(({ notes, next_page }) =>
        viaGlabDecoder("gitlab::issue::notes", notes, decodeIssueNotesJson).pipe(
          Effect.map((decoded) => ({
            comments: decoded.comments,
            next: followingPage(next_page, input.page, decoded.rawCount, PAGE_SIZE),
          })),
        ),
      ),
    );

  /**
   * The newest comments, oldest of them first, and the page to read back from. The worker pages
   * notes oldest first with system notes among them and takes no order, so the latest comments
   * are on its last page: it is walked to, and a conversation longer than the walk is null
   * rather than shown from the wrong end.
   */
  const latestComments = Effect.fn("GitLabManagedIssues.latestComments")(function* (input: {
    readonly host: string;
    readonly scope: string;
    readonly iid: number;
  }) {
    const pages: Array<{ readonly page: number; readonly comments: ReadonlyArray<IssueComment> }> =
      [];
    let page: number | null = 1;
    for (let count = 0; page !== null && count < MAX_NOTE_PAGES; count++) {
      const answer: {
        readonly comments: ReadonlyArray<IssueComment>;
        readonly next: number | null;
      } = yield* notesPage({ ...input, page });
      pages.push({ page, comments: answer.comments });
      page = answer.next;
    }
    if (page !== null) return null;
    // The newest pages, enough of them to fill one page of comments.
    const shown: Array<(typeof pages)[number]> = [];
    let count = 0;
    let index = pages.length - 1;
    for (; index >= 0 && count < PAGE_SIZE; index--) {
      shown.push(pages[index]!);
      count += pages[index]!.comments.length;
    }
    const comments = shown.toReversed().flatMap((shownPage) => shownPage.comments);
    // Every page was read, so the cursor can skip older pages that hold only system notes.
    while (index >= 0 && pages[index]!.comments.length === 0) index--;
    return { comments, nextCursor: index >= 0 ? String(pages[index]!.page) : null };
  });

  return {
    kind: TRACKER,
    capabilities: { ...MANAGED_ISSUE_CAPABILITIES, search: true },

    getViewer: (input) =>
      call("gitlab::user::view", { host: input.host }, account, Viewer).pipe(
        Effect.map((user) => user.username),
        Effect.mapError(fail("getViewer")),
      ),

    listIssues: Effect.fn("GitLabManagedIssues.listIssues")(function* (input) {
      const page = parsePage(input.cursor);
      if (page === null) return yield* refused("listIssues", "not-found", "Unknown cursor.");
      if (input.involvement === "mentioned") {
        return yield* refused(
          "listIssues",
          "failed",
          "iii cannot list the issues that mention you.",
        );
      }
      const perPage = Math.min(Math.max(input.limit, 1), PAGE_SIZE);
      const text = input.query?.trim() ?? "";
      // The worker takes one assignee, so an assigned listing narrowed to someone else keeps only
      // the rows also assigned to the viewer, as the `glab` reader does.
      const assignee =
        input.assignee ?? (input.involvement === "assigned" ? input.viewer : undefined);
      const alsoAssignedTo =
        input.involvement === "assigned" && input.assignee !== undefined
          ? input.viewer.toLowerCase()
          : null;
      const list = yield* call(
        "gitlab::issue::list",
        { host: input.host, repository: input.scope },
        {
          ...account,
          project: input.scope,
          state: input.state === "open" ? "opened" : input.state,
          ...(input.involvement === "authored" ? { author: input.viewer } : {}),
          ...(assignee === undefined ? {} : { assignee }),
          ...(text.length === 0 ? {} : { search: text }),
          ...(input.labels === undefined || input.labels.length === 0
            ? {}
            : { labels: input.labels }),
          page,
          per_page: perPage,
        },
        IssueRows,
      ).pipe(
        Effect.flatMap(({ issues, next_page }) =>
          viaGlabDecoder("gitlab::issue::list", issues, decodeIssueListJson).pipe(
            Effect.map((decoded) => ({ ...decoded, next_page })),
          ),
        ),
        Effect.mapError(fail("listIssues")),
      );
      return {
        items:
          alsoAssignedTo === null
            ? list.items
            : list.items.filter((issue) =>
                issue.assignees.some((actor) => actor.login.toLowerCase() === alsoAssignedTo),
              ),
        nextCursor: toCursor(followingPage(list.next_page, page, list.rawCount, perPage)),
      };
    }),

    getIssue: Effect.fn("GitLabManagedIssues.getIssue")(function* (input) {
      const iid = parseIid(input.key);
      if (iid === null) return yield* refused("getIssue", "not-found", "No such issue.");
      const [issue, notes] = yield* Effect.all(
        [
          call(
            "gitlab::issue::view",
            { host: input.host, repository: input.scope },
            { ...account, project: input.scope, iid },
            Schema.Unknown,
          ).pipe(
            Effect.flatMap((row) =>
              viaGlabDecoder("gitlab::issue::view", [row], decodeIssueDetailListJson),
            ),
          ),
          latestComments({ host: input.host, scope: input.scope, iid }).pipe(
            Effect.map((latest) =>
              latest === null
                ? { comments: [], nextCursor: null, unavailable: true }
                : { ...latest, unavailable: false },
            ),
            // The issue still shows when its conversation cannot be read, marked as such.
            Effect.orElseSucceed(() => ({ comments: [], nextCursor: null, unavailable: true })),
          ),
        ],
        { concurrency: 2 },
      ).pipe(Effect.mapError(fail("getIssue")));
      if (issue === null) return yield* refused("getIssue", "not-found", "No such issue.");
      return {
        ...issue,
        viewer: null,
        viewerPermissions: MANAGED_ISSUE_PERMISSIONS,
        states: ISSUE_STATES,
        comments: notes.comments,
        commentsCursor: notes.nextCursor,
        ...(notes.unavailable ? { commentsUnavailable: true } : {}),
        events: [],
        linkedPullRequests: [],
      };
    }),

    getComments: Effect.fn("GitLabManagedIssues.getComments")(
      function* (input) {
        const iid = parseIid(input.key);
        const start = parsePage(input.cursor);
        if (iid === null || start === null) {
          return yield* refused("getComments", "not-found", "Unknown cursor.");
        }
        // Paging back from the newest, past pages that hold only system notes.
        let page = start;
        for (let count = 0; count < MAX_NOTE_PAGES; count++, page--) {
          const { comments } = yield* notesPage({
            host: input.host,
            scope: input.scope,
            iid,
            page,
          });
          if (comments.length > 0 || page === 1) {
            return { comments, nextCursor: page > 1 ? String(page - 1) : null };
          }
        }
        return { comments: [], nextCursor: String(page) };
      },
      Effect.mapError((error) =>
        error._tag === "ManagedForgeReadError" ? fail("getComments")(error) : error,
      ),
    ),
  };
}
