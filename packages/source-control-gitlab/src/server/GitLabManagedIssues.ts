/**
 * GitLab issues read through iii's `gitlab` worker instead of `glab`. Reads only; the worker reads
 * no label or state events and no linked merge requests, so those stay off in the capabilities.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { IssueTrackerKind } from "@t3tools/contracts";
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
  NoteRows,
  parseIid,
  viaGlabDecoder,
  Viewer,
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

const TRACKER = IssueTrackerKind.make("gitlab");

/** Note pages walked to reach an issue's newest comments where the worker takes no order. */
const MAX_NOTE_PAGES = 20;
/**
 * Rows a caller-sized listing page needs before matching the one before counts as a repeat: a
 * server ignoring `page` repeats a whole page, while one or two rows can move between reads.
 */
const SHIFT_TOLERANT_ROWS = 10;
/** Marks a comments cursor for newest-first pages, so one from the other order is refused. */
const NEWEST_FIRST = "n";

export function makeGitLabManagedIssues({
  reads,
  bounds,
  capabilities,
}: GitLabManagedReadsOptions): IssueTrackerApi {
  const call = boundedManagedReads(reads, bounds);
  const account = { account: bounds.account };
  const newestFirst = capabilities?.noteOrder === true;

  const fail = (operation: string) => (error: ManagedForgeReadError) =>
    toIssueTrackerError(TRACKER, operation, error);
  const refused = (operation: string, reason: "not-found" | "failed", detail: string) =>
    new IssueTrackerError({ tracker: TRACKER, operation, reason, detail });
  const repeated = (operation: string) =>
    refused(operation, "failed", "iii answered a later page with the same rows as the one before.");

  /** One page of notes; newest first and comments only where the worker can order them. */
  const notesPage = (input: {
    readonly host: string;
    readonly scope: string;
    readonly iid: number;
    readonly page: number;
  }) =>
    call(
      "gitlab::issue::notes",
      { host: input.host, repository: input.scope },
      {
        ...account,
        project: input.scope,
        iid: input.iid,
        page: input.page,
        per_page: PAGE_SIZE,
        ...(newestFirst ? { sort: "desc", activity_filter: "only_comments" } : {}),
      },
      NoteRows,
    ).pipe(
      Effect.flatMap(({ notes, next_page }) =>
        viaGlabDecoder("gitlab::issue::notes", notes, decodeIssueNotesJson).pipe(
          Effect.map((decoded) => ({
            // Shown oldest first, so a newest-first page reads in order.
            comments: newestFirst ? decoded.comments.toReversed() : decoded.comments,
            ids: [
              ...decoded.comments.map((comment) => comment.id),
              ...decoded.events.map((event) => event.id),
            ],
            next: followingPage(next_page, input.page, decoded.rawCount, PAGE_SIZE),
          })),
        ),
      ),
    );

  /**
   * The newest comments, oldest of them first, and the cursor to read back from; null when they
   * cannot be reached. A worker that orders notes puts them on its first page. One that cannot
   * pages oldest first with system notes among them, so its last page is walked to, and a
   * conversation longer than the walk is null rather than shown from the wrong end.
   */
  const latestComments = Effect.fn("GitLabManagedIssues.latestComments")(function* (input: {
    readonly host: string;
    readonly scope: string;
    readonly iid: number;
  }) {
    if (newestFirst) {
      const first = yield* notesPage({ ...input, page: 1 });
      return {
        comments: first.comments,
        nextCursor:
          first.next === null ? null : encodePageCursor(NEWEST_FIRST, first.next, first.ids),
      };
    }
    const walk = yield* readPages(MAX_NOTE_PAGES, (page) =>
      notesPage({ ...input, page }).pipe(Effect.map((answer) => ({ ...answer, value: answer }))),
    );
    if (walk.truncated) return null;
    const pages = walk.pages;
    // The newest pages, enough of them to fill one page of comments.
    const shown: Array<(typeof pages)[number]> = [];
    let count = 0;
    let index = pages.length - 1;
    for (; index >= 0 && count < PAGE_SIZE; index--) {
      shown.push(pages[index]!);
      count += pages[index]!.value.comments.length;
    }
    const comments = shown.toReversed().flatMap((shownPage) => shownPage.value.comments);
    // Every page was read, so the cursor can skip older pages that hold only system notes.
    while (index >= 0 && pages[index]!.value.comments.length === 0) index--;
    return {
      comments,
      nextCursor:
        index >= 0 ? encodePageCursor("", pages[index]!.page, pages[index + 1]!.ids) : null,
    };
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
      const cursor = parsePageCursor(input.cursor);
      if (cursor === null) return yield* refused("listIssues", "not-found", "Unknown cursor.");
      const page = cursor.page;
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
          ...(capabilities?.listOrder === true
            ? { order_by: input.sort === "created" ? "created_at" : "updated_at", sort: "desc" }
            : {}),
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
      const ids = list.items.map((issue) => issue.key);
      if (repeatsPage(ids, cursor.previous, SHIFT_TOLERANT_ROWS)) {
        return yield* repeated("listIssues");
      }
      const next = followingPage(list.next_page, page, list.rawCount, perPage);
      return {
        items:
          alsoAssignedTo === null
            ? list.items
            : list.items.filter((issue) =>
                issue.assignees.some((actor) => actor.login.toLowerCase() === alsoAssignedTo),
              ),
        nextCursor: next === null ? null : encodePageCursor("", next, ids),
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
        const cursor = parsePageCursor(input.cursor, newestFirst ? NEWEST_FIRST : "");
        if (iid === null || cursor === null) {
          return yield* refused("getComments", "not-found", "Unknown cursor.");
        }
        const target = { host: input.host, scope: input.scope, iid };
        if (newestFirst) {
          // Each later page is older; a page that repeats the one before would shorten history.
          const answer = yield* notesPage({ ...target, page: cursor.page });
          if (repeatsPage(answer.ids, cursor.previous)) return yield* repeated("getComments");
          return {
            comments: answer.comments,
            nextCursor:
              answer.next === null ? null : encodePageCursor(NEWEST_FIRST, answer.next, answer.ids),
          };
        }
        // Paging back from the newest, past pages that hold only system notes.
        let page = cursor.page;
        let previous = cursor.previous;
        let lastIds: ReadonlyArray<string> = [];
        for (let count = 0; count < MAX_NOTE_PAGES; count++, page--) {
          const answer = yield* notesPage({ ...target, page });
          if (repeatsPage(answer.ids, previous)) return yield* repeated("getComments");
          if (answer.comments.length > 0 || page === 1) {
            return {
              comments: answer.comments,
              nextCursor: page > 1 ? encodePageCursor("", page - 1, answer.ids) : null,
            };
          }
          previous = pageFingerprint(answer.ids);
          lastIds = answer.ids;
        }
        // The walk's own cap: hand back where it stopped rather than read on.
        return { comments: [], nextCursor: encodePageCursor("", page, lastIds) };
      },
      Effect.mapError((error) =>
        error._tag === "ManagedForgeReadError" ? fail("getComments")(error) : error,
      ),
    ),
  };
}
