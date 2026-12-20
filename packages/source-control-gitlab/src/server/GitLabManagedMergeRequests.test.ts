import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  fakeManagedForgeReads,
  readError,
} from "@t3tools/source-control-testing/fakeManagedForgeReads";

import { makeGitLabManagedMergeRequests } from "./GitLabManagedMergeRequests.ts";

const HOST = "gitlab.example.test";
const PROJECT = "group/app";
const USER = { id: 1, name: "Ada", username: "ada", web_url: `https://${HOST}/ada` };
const target = { cwd: "/repo", host: HOST, repository: PROJECT };

const MERGE_REQUEST = {
  assignees: [],
  author: USER,
  created_at: "2026-11-01T00:00:00Z",
  description: "Fixes the crash.",
  detailed_merge_status: "mergeable",
  draft: false,
  has_conflicts: false,
  id: 500,
  iid: 12,
  labels: [],
  project_id: 3,
  sha: "abc123",
  source_branch: "fix/crash",
  state: "opened",
  target_branch: "main",
  title: "Fix crash on save",
  updated_at: "2026-11-03T00:00:00Z",
  user_notes_count: 2,
  web_url: `https://${HOST}/${PROJECT}/-/merge_requests/12`,
};

function mergeRequests(answers: Parameters<typeof fakeManagedForgeReads>[0]) {
  const fake = fakeManagedForgeReads(answers);
  return {
    calls: fake.calls,
    provider: makeGitLabManagedMergeRequests({
      reads: fake.reads,
      bounds: { host: HOST, account: "work", repositories: [PROJECT] },
    }),
  };
}

describe("GitLabManagedMergeRequests", () => {
  it.effect("treats an answer it cannot decode as a failed read", () =>
    Effect.gen(function* () {
      const { provider } = mergeRequests({ "gitlab::mr::list": () => ({ unexpected: true }) });

      const error = yield* provider
        .listChangeRequests({
          ...target,
          state: "open",
          involvement: "all",
          viewer: "ada",
          limit: 20,
        })
        .pipe(Effect.flip);

      expect(error.reason).toBe("failed");
    }),
  );

  it.effect("refuses a repository outside its bounds without asking iii", () =>
    Effect.gen(function* () {
      const { provider, calls } = mergeRequests({ "gitlab::mr::view": () => MERGE_REQUEST });

      const error = yield* provider
        .getChangeRequest({ ...target, repository: "other/app", number: 12 })
        .pipe(Effect.flip);

      expect(error.reason).toBe("forbidden");
      expect(calls).toEqual([]);
      expect(provider.servesHost?.("gitlab.other.test")).toBe(false);
    }),
  );

  it.effect("refuses every write without asking iii", () =>
    Effect.gen(function* () {
      const { provider, calls } = mergeRequests({});

      const error = yield* provider
        .comment({ ...target, number: 12, body: "hi" })
        .pipe(Effect.flip);

      expect(error.reason).toBe("forbidden");
      expect(calls).toEqual([]);
      expect(provider.capabilities).toMatchObject({ comment: false, actions: [] });
    }),
  );

  it.effect("pages merge requests by offset and says when more may follow", () =>
    Effect.gen(function* () {
      const rows = Array.from({ length: 100 }, (_, index) => ({
        ...MERGE_REQUEST,
        id: 1000 + index,
        iid: 100 + index,
      }));
      const { provider, calls } = mergeRequests({
        "gitlab::mr::list": () => ({ merge_requests: rows }),
      });

      const page = yield* provider.listChangeRequests({
        ...target,
        state: "open",
        involvement: "reviewing",
        viewer: "ada",
        limit: 30,
        cursor: { updatedBefore: MERGE_REQUEST.updated_at, delivered: 130 },
      });

      expect(calls[0]?.input).toMatchObject({ page: 2, per_page: 100, reviewer: "ada" });
      expect(page.items.map((item) => item.number)).toEqual(
        rows.slice(30, 60).map((row) => row.iid),
      );
      expect(page).toMatchObject({ cursorAdvance: 30, continues: true });
    }),
  );

  it.effect("splits discussions into review threads and plain comments", () =>
    Effect.gen(function* () {
      const note = { author: USER, created_at: MERGE_REQUEST.updated_at, system: false };
      const { provider } = mergeRequests({
        "gitlab::mr::commits": () => ({
          commits: [
            {
              author_name: "Ada",
              committed_date: MERGE_REQUEST.updated_at,
              id: "abc123",
              short_id: "abc123",
              title: "Fix crash",
            },
          ],
          next_page: null,
        }),
        "gitlab::mr::discussions": () => ({
          discussions: [
            { id: "d1", individual_note: true, notes: [{ ...note, body: "Looks good.", id: 1 }] },
            {
              id: "d2",
              individual_note: false,
              notes: [
                {
                  ...note,
                  body: "Rename this.",
                  id: 2,
                  // The worker's own position shape, which carries no position_type.
                  position: {
                    new_line: 4,
                    new_path: "src/a.ts",
                    old_line: null,
                    old_path: "src/a.ts",
                  },
                  resolvable: true,
                  resolved: false,
                },
              ],
            },
          ],
        }),
      });

      const activity = yield* provider.getChangeRequestActivity({ ...target, number: 12 });

      expect(activity.comments.map((comment) => comment.body)).toEqual(["Looks good."]);
      expect(activity.reviewThreads).toMatchObject([
        { id: "d2", path: "src/a.ts", line: 4, isResolved: false },
      ]);
      expect(activity.commentsTruncated).toBe(false);
      expect(activity.commits.map((commit) => commit.oid)).toEqual(["abc123"]);
    }),
  );

  it.effect("reports a diff with a withheld file as truncated", () =>
    Effect.gen(function* () {
      const file = { deleted_file: false, new_file: false, renamed_file: false };
      const { provider } = mergeRequests({
        "gitlab::mr::diff": () => ({
          diffs: [
            { ...file, diff: "@@ -1 +1 @@\n-a\n+b\n", new_path: "src/a.ts", old_path: "src/a.ts" },
            { ...file, diff: "", new_path: "big.json", old_path: "big.json", too_large: true },
          ],
        }),
      });

      const slice = yield* provider.getDiff({ ...target, number: 12 });

      expect(slice.patch).toContain("src/a.ts");
      expect(slice).toMatchObject({ truncated: true, nextCursor: null });
    }),
  );

  it.effect("flags review threads past the pages it reads as truncated", () =>
    Effect.gen(function* () {
      const { provider } = mergeRequests({
        "gitlab::mr::commits": () => ({ commits: [], next_page: null }),
        "gitlab::mr::discussions": (input) => ({
          discussions: [],
          next_page: Number(input.page) + 1,
        }),
      });

      const activity = yield* provider.getChangeRequestActivity({ ...target, number: 12 });

      expect(activity).toMatchObject({ commentsTruncated: true, reviewThreadsTruncated: true });
    }),
  );

  it.effect("follows the worker's next page past a short one", () =>
    Effect.gen(function* () {
      const file = { deleted_file: false, new_file: false, renamed_file: false };
      const { provider } = mergeRequests({
        "gitlab::mr::diff": () => ({
          diffs: [{ ...file, diff: "@@ -1 +1 @@\n-a\n+b\n", new_path: "a", old_path: "a" }],
          next_page: 2,
        }),
      });

      const slice = yield* provider.getDiff({ ...target, number: 12 });

      expect(slice).toMatchObject({ truncated: false, nextCursor: "2" });
    }),
  );

  it.effect("treats an empty diff as possibly withheld, even on an added file", () =>
    Effect.gen(function* () {
      const file = { deleted_file: false, new_file: true, renamed_file: false };
      const { provider } = mergeRequests({
        "gitlab::mr::diff": () => ({
          diffs: [{ ...file, diff: "", new_path: "app.bin", old_path: "app.bin" }],
          next_page: null,
        }),
      });

      const slice = yield* provider.getDiff({ ...target, number: 12 });

      expect(slice.truncated).toBe(true);
    }),
  );

  it.effect("reads mergeability from the detailed merge status the worker keeps", () =>
    Effect.gen(function* () {
      const { provider } = mergeRequests({ "gitlab::mr::view": () => MERGE_REQUEST });

      const detail = yield* provider.getChangeRequest({ ...target, number: 12 });

      expect(detail.mergeability).toBe("mergeable");
    }),
  );

  it.effect("consumes unreadable rows at the end of a page so paging moves on", () =>
    Effect.gen(function* () {
      const rows: Array<unknown> = Array.from({ length: 99 }, (_, index) => ({
        ...MERGE_REQUEST,
        id: 1000 + index,
        iid: 100 + index,
      }));
      rows.push({ unreadable: true });
      const { provider } = mergeRequests({
        "gitlab::mr::list": () => ({ merge_requests: rows, next_page: 2 }),
      });

      const page = yield* provider.listChangeRequests({
        ...target,
        state: "open",
        involvement: "all",
        viewer: "ada",
        limit: 150,
      });

      expect(page.items).toHaveLength(99);
      expect(page.items[0]?.mergeability).toBe("mergeable");
      expect(page).toMatchObject({ cursorAdvance: 100, continues: true });
    }),
  );

  it.effect("consumes unreadable rows after an exact-limit page so the next page still shows", () =>
    Effect.gen(function* () {
      const readable = Array.from({ length: 30 }, (_, index) => ({
        ...MERGE_REQUEST,
        id: 2000 + index,
        iid: 200 + index,
      }));
      const padding = Array.from({ length: 69 }, (_, index) => ({
        ...MERGE_REQUEST,
        id: 3000 + index,
        iid: 300 + index,
      }));
      const { provider } = mergeRequests({
        "gitlab::mr::list": () => ({
          merge_requests: [...padding, ...readable, { unreadable: true }],
          next_page: 2,
        }),
      });

      const page = yield* provider.listChangeRequests({
        ...target,
        state: "open",
        involvement: "all",
        viewer: "ada",
        limit: 30,
        cursor: { updatedBefore: MERGE_REQUEST.updated_at, delivered: 69 },
      });

      expect(page.items.map((item) => item.number)).toEqual(readable.map((row) => row.iid));
      expect(page).toMatchObject({ cursorAdvance: 31, continues: true });
    }),
  );

  it.effect("keeps a place to resume past a page with no readable rows", () =>
    Effect.gen(function* () {
      const { provider } = mergeRequests({
        "gitlab::mr::list": () => ({
          merge_requests: Array.from({ length: 100 }, () => ({ unreadable: true })),
          next_page: 2,
        }),
      });

      const page = yield* provider.listChangeRequests({
        ...target,
        state: "open",
        involvement: "all",
        viewer: "ada",
        limit: 30,
      });

      expect(page).toMatchObject({
        items: [],
        cursorAdvance: 100,
        continues: true,
        resumeAfter: "100",
      });
    }),
  );

  it.effect("fails the activity when commits cannot be read rather than showing none", () =>
    Effect.gen(function* () {
      const { provider } = mergeRequests({
        "gitlab::mr::discussions": () => ({ discussions: [], next_page: null }),
        "gitlab::mr::commits": () => readError("gitlab::mr::commits", "unavailable"),
      });

      const error = yield* provider
        .getChangeRequestActivity({ ...target, number: 12 })
        .pipe(Effect.flip);

      expect(error.reason).toBe("failed");
    }),
  );

  describe("merge request commits", () => {
    const commit = (id: number, dates: Record<string, string>) => ({
      author_name: "Ada",
      id: `c${String(id).padStart(3, "0")}`,
      short_id: `c${id}`,
      title: `Commit ${id}`,
      ...dates,
    });
    const dated = (id: number) =>
      commit(id, {
        committed_date: `2026-11-01T00:${String(Math.floor(id / 60)).padStart(2, "0")}:${String(id % 60).padStart(2, "0")}Z`,
      });
    /** Worker pages, each newest first, as `gitlab::mr::commits` answers. */
    const activityWith = (pages: ReadonlyArray<ReadonlyArray<unknown>>) =>
      mergeRequests({
        "gitlab::mr::discussions": () => ({ discussions: [], next_page: null }),
        "gitlab::mr::commits": (input) => {
          const page = Number(input.page);
          return {
            commits: pages[page - 1] ?? [],
            next_page: page < pages.length ? page + 1 : null,
          };
        },
      }).provider.getChangeRequestActivity({ ...target, number: 12 });

    it.effect("fails rather than dropping a commit the decoder cannot date", () =>
      Effect.gen(function* () {
        const first = Array.from({ length: 100 }, (_, index) => dated(102 - index));
        const error = yield* activityWith([first, [commit(2, {}), dated(1)]]).pipe(Effect.flip);

        expect(error.reason).toBe("failed");
      }),
    );

    it.effect("keeps a commit dated only by created_at", () =>
      Effect.gen(function* () {
        const activity = yield* activityWith([
          [dated(2), commit(1, { created_at: "2026-10-31T00:00:00Z" })],
        ]);

        expect(activity.commits.map((entry) => entry.oid)).toEqual(["c001", "c002"]);
      }),
    );

    it.effect("orders every page's commits oldest first", () =>
      Effect.gen(function* () {
        const first = Array.from({ length: 100 }, (_, index) => dated(103 - index));
        const activity = yield* activityWith([first, [dated(3), dated(2), dated(1)]]);

        expect(activity.commits.map((entry) => entry.oid)).toEqual(
          Array.from({ length: 103 }, (_, index) => `c${String(index + 1).padStart(3, "0")}`),
        );
      }),
    );

    it.effect("reads a merge request without commits as an empty history", () =>
      Effect.gen(function* () {
        const activity = yield* activityWith([[]]);

        expect(activity.commits).toEqual([]);
      }),
    );
  });
});
