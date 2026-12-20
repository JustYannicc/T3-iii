import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  fakeManagedForgeReads,
  readError,
} from "@t3tools/source-control-testing/fakeManagedForgeReads";

import type { GitLabWorkerCapabilities } from "./gitLabManagedJson.ts";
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

function mergeRequests(
  answers: Parameters<typeof fakeManagedForgeReads>[0],
  capabilities?: GitLabWorkerCapabilities,
) {
  const fake = fakeManagedForgeReads(answers);
  return {
    calls: fake.calls,
    provider: makeGitLabManagedMergeRequests({
      reads: fake.reads,
      bounds: { host: HOST, account: "work", repositories: [PROJECT] },
      ...(capabilities === undefined ? {} : { capabilities }),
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

      expect(slice).toMatchObject({ truncated: false, nextCursor: expect.stringMatching(/^2\./) });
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
        resumeAfter: expect.stringMatching(/^2\.0\.1\./),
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
  describe("with a newer worker", () => {
    const listing = {
      ...target,
      state: "open",
      involvement: "all",
      viewer: "ada",
      limit: 30,
    } as const;
    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      ...MERGE_REQUEST,
      id: 4000 + index,
      iid: 400 + index,
    }));

    it.effect("orders the listing by update only where the worker can", () =>
      Effect.gen(function* () {
        const answers = { "gitlab::mr::list": () => ({ merge_requests: [MERGE_REQUEST] }) };
        const ordered = mergeRequests(answers, { listOrder: true });
        const unordered = mergeRequests(answers);

        yield* ordered.provider.listChangeRequests(listing);
        yield* unordered.provider.listChangeRequests(listing);

        expect(ordered.calls[0]?.input).toMatchObject({ order_by: "updated_at", sort: "desc" });
        expect(unordered.calls[0]?.input).not.toHaveProperty("order_by");
      }),
    );

    it.effect("stops a listing, truncated, at a later page that repeats the one before", () =>
      Effect.gen(function* () {
        const { provider } = mergeRequests({
          "gitlab::mr::list": () => ({ merge_requests: fullPage, next_page: 2 }),
        });

        // Reading on within page 1 asks for it again, which is no repeat.
        const first = yield* provider.listChangeRequests({ ...listing, limit: 60 });
        const within = yield* provider.listChangeRequests({
          ...listing,
          limit: 60,
          cursor: {
            updatedBefore: MERGE_REQUEST.updated_at,
            delivered: 60,
            resumeAfter: first.resumeAfter,
          },
        });
        const repeated = yield* provider.listChangeRequests({
          ...listing,
          cursor: {
            updatedBefore: MERGE_REQUEST.updated_at,
            delivered: 100,
            resumeAfter: within.resumeAfter,
          },
        });

        expect(within.items).toHaveLength(40);
        expect(repeated).toMatchObject({ items: [], truncated: true, continues: false });
      }),
    );

    it.effect(
      "reads changed-file counts, including a capped one, and leaves out a missing one",
      () =>
        Effect.gen(function* () {
          const counts: Array<string | undefined> = ["12", "1000+", undefined];
          const read = (changes_count: string | undefined) =>
            mergeRequests({
              "gitlab::mr::view": () => ({
                ...MERGE_REQUEST,
                ...(changes_count === undefined ? {} : { changes_count }),
              }),
            }).provider;

          const details = yield* Effect.forEach(counts, (count) =>
            read(count).getChangeRequest({ ...target, number: 12 }),
          );
          const summaries = yield* Effect.forEach(counts, (count) =>
            read(count).getChangeRequestSummary!({ ...target, number: 12 }),
          );

          expect(details.map((detail) => detail.changedFiles)).toEqual([12, 1000, 0]);
          expect(summaries.map((summary) => summary.changedFiles)).toEqual([12, 1000, undefined]);
        }),
    );

    describe("diff flags", () => {
      const file = {
        deleted_file: false,
        new_file: false,
        renamed_file: false,
        new_path: "run.sh",
        old_path: "run.sh",
      };
      const slice = (
        diffs: ReadonlyArray<Record<string, unknown>>,
        capabilities?: GitLabWorkerCapabilities,
      ) =>
        mergeRequests(
          { "gitlab::mr::diff": () => ({ diffs, next_page: null }) },
          capabilities,
        ).provider.getDiff({ ...target, number: 12 });
      const flags = { diffFlags: true };

      it.effect("trusts an empty diff only when both flags say false", () =>
        Effect.gen(function* () {
          const modeOnly = {
            ...file,
            diff: "",
            a_mode: "100644",
            b_mode: "100755",
            collapsed: false,
            too_large: false,
          };

          const known = yield* slice([modeOnly], flags);
          const unknown = yield* slice([{ ...modeOnly, collapsed: null }], flags);
          const olderWorker = yield* slice([modeOnly]);

          expect(known.truncated).toBe(false);
          expect(known.patch).toContain("old mode 100644");
          expect(known.patch).toContain("new mode 100755");
          expect(unknown.truncated).toBe(true);
          expect(olderWorker.truncated).toBe(true);
        }),
      );

      it.effect("never trusts a diff GitLab flagged, even one with lines in it", () =>
        Effect.gen(function* () {
          const partial = { ...file, diff: "@@ -1 +1 @@\n-a\n+b\n", too_large: false };

          const collapsed = yield* slice([{ ...partial, collapsed: true }], flags);
          const tooLarge = yield* slice([{ ...partial, collapsed: false, too_large: true }], flags);

          expect([collapsed.truncated, tooLarge.truncated]).toEqual([true, true]);
        }),
      );
    });

    it.effect("ends a diff, truncated, at a later page that repeats the one before", () =>
      Effect.gen(function* () {
        const diffs = Array.from({ length: 10 }, (_, index) => ({
          deleted_file: false,
          new_file: false,
          renamed_file: false,
          diff: "@@ -1 +1 @@\n-a\n+b\n",
          new_path: `f${index}`,
          old_path: `f${index}`,
        }));
        const { provider } = mergeRequests({
          "gitlab::mr::diff": () => ({ diffs, next_page: 2 }),
        });

        const first = yield* provider.getDiff({ ...target, number: 12 });
        const second = yield* provider.getDiff({
          ...target,
          number: 12,
          cursor: first.nextCursor!,
        });

        expect(second).toEqual({ patch: "", truncated: true, nextCursor: null });
      }),
    );

    it.effect("marks threads truncated, and fails commits, when a page repeats", () =>
      Effect.gen(function* () {
        const discussion = (id: number) => ({ id: `d${id}`, individual_note: false, notes: [] });
        const sameDiscussions = Array.from({ length: 100 }, (_, index) => discussion(index));
        const threads = yield* mergeRequests({
          "gitlab::mr::commits": () => ({ commits: [], next_page: null }),
          "gitlab::mr::discussions": () => ({ discussions: sameDiscussions, next_page: 2 }),
        }).provider.getChangeRequestActivity({ ...target, number: 12 });

        const sameCommits = Array.from({ length: 100 }, (_, index) => ({
          author_name: "Ada",
          committed_date: MERGE_REQUEST.updated_at,
          id: `c${index}`,
          short_id: `c${index}`,
          title: "Commit",
        }));
        const commits = yield* mergeRequests({
          "gitlab::mr::commits": () => ({ commits: sameCommits, next_page: 2 }),
          "gitlab::mr::discussions": () => ({ discussions: [], next_page: null }),
        })
          .provider.getChangeRequestActivity({ ...target, number: 12 })
          .pipe(Effect.flip);

        expect(threads).toMatchObject({ commentsTruncated: true, reviewThreadsTruncated: true });
        expect(commits.reason).toBe("failed");
      }),
    );
  });

  it.effect("still catches a short fixed-size page repeated with a next page", () =>
    Effect.gen(function* () {
      const few = Array.from({ length: 5 }, (_, index) => ({
        id: `d${index}`,
        individual_note: false,
        notes: [],
      }));
      const activity = yield* mergeRequests({
        "gitlab::mr::commits": () => ({ commits: [], next_page: null }),
        "gitlab::mr::discussions": (input) => ({
          discussions: few,
          next_page: Number(input.page) + 1,
        }),
      }).provider.getChangeRequestActivity({ ...target, number: 12 });

      expect(activity.reviewThreadsTruncated).toBe(true);
    }),
  );

  describe("listing continuation", () => {
    const row = (iid: number) => ({ ...MERGE_REQUEST, id: 9000 + iid, iid });
    const rowsFrom = (first: number, count: number) =>
      Array.from({ length: count }, (_, index) => row(first + index));
    type Pages = Record<
      number,
      { readonly rows: ReadonlyArray<unknown>; readonly next: number | null }
    >;

    /** Reads a listing to its end the way the service does: delivered plus cursorAdvance, and resumeAfter. */
    const walk = (pages: Pages, limit: number) =>
      Effect.gen(function* () {
        const { provider, calls } = mergeRequests({
          "gitlab::mr::list": (input) => {
            const page = pages[Number(input.page)] ?? { rows: [], next: null };
            return { merge_requests: page.rows, next_page: page.next };
          },
        });
        const seen: Array<number> = [];
        let delivered = 0;
        let resumeAfter: string | undefined;
        let last: { readonly truncated: boolean; readonly continues: boolean } | undefined;
        for (let step = 0; step < 12; step++) {
          const slice = yield* provider.listChangeRequests({
            ...target,
            state: "open",
            involvement: "all",
            viewer: "ada",
            limit,
            ...(step === 0
              ? {}
              : {
                  cursor: {
                    updatedBefore: MERGE_REQUEST.updated_at,
                    delivered,
                    ...(resumeAfter === undefined ? {} : { resumeAfter }),
                  },
                }),
          });
          seen.push(...slice.items.map((item) => item.number));
          expect(slice.cursorAdvance ?? 0).toBeGreaterThanOrEqual(0);
          delivered += slice.cursorAdvance ?? slice.items.length;
          resumeAfter = slice.resumeAfter;
          last = slice;
          if (!slice.continues) break;
        }
        return { seen, asked: calls.map((call) => Number(call.input.page)), last };
      });

    it.effect("reads on past a short or empty page to the page the worker names", () =>
      Effect.gen(function* () {
        const short = yield* walk(
          { 1: { rows: rowsFrom(1, 2), next: 2 }, 2: { rows: rowsFrom(3, 1), next: null } },
          100,
        );
        const empty = yield* walk(
          { 1: { rows: [], next: 2 }, 2: { rows: rowsFrom(3, 1), next: null } },
          100,
        );

        expect(short).toMatchObject({ seen: [1, 2, 3], asked: [1, 2], last: { continues: false } });
        expect(empty).toMatchObject({ seen: [3], asked: [1, 2], last: { continues: false } });
      }),
    );

    it.effect("follows a next page that skips ahead", () =>
      Effect.gen(function* () {
        const result = yield* walk(
          { 1: { rows: rowsFrom(1, 100), next: 5 }, 5: { rows: rowsFrom(501, 2), next: null } },
          100,
        );

        expect(result.asked).toEqual([1, 5]);
        expect(result.seen).toEqual([...rowsFrom(1, 100), ...rowsFrom(501, 2)].map((r) => r.iid));
      }),
    );

    it.effect("reads one page across several slices without repeating or skipping a row", () =>
      Effect.gen(function* () {
        const result = yield* walk(
          { 1: { rows: rowsFrom(1, 100), next: 2 }, 2: { rows: rowsFrom(101, 5), next: null } },
          30,
        );

        expect(result.asked).toEqual([1, 1, 1, 1, 2]);
        expect(result.seen).toEqual(rowsFrom(1, 105).map((r) => r.iid));
      }),
    );

    it.effect("moves on, never backwards, when the page shrank since the last slice", () =>
      Effect.gen(function* () {
        const { provider } = mergeRequests({
          "gitlab::mr::list": () => ({ merge_requests: rowsFrom(1, 40), next_page: 2 }),
        });

        const slice = yield* provider.listChangeRequests({
          ...target,
          state: "open",
          involvement: "all",
          viewer: "ada",
          limit: 30,
          cursor: {
            updatedBefore: MERGE_REQUEST.updated_at,
            delivered: 60,
            resumeAfter: "1.60.1.00000000",
          },
        });

        expect(slice).toMatchObject({ items: [], cursorAdvance: 0, continues: true });
        expect(slice.resumeAfter).toMatch(/^2\.0\.1\./);
      }),
    );

    it.effect("stops, truncated, at a page that repeats the one before or points back", () =>
      Effect.gen(function* () {
        const repeated = yield* walk(
          { 1: { rows: rowsFrom(1, 100), next: 2 }, 2: { rows: rowsFrom(1, 100), next: 3 } },
          100,
        );
        const backwards = yield* walk({ 1: { rows: rowsFrom(1, 3), next: 1 } }, 100);

        expect(repeated).toMatchObject({
          seen: rowsFrom(1, 100).map((r) => r.iid),
          asked: [1, 2],
          last: { truncated: true, continues: false },
        });
        expect(backwards).toMatchObject({
          seen: [1, 2, 3],
          asked: [1],
          last: { truncated: true, continues: false },
        });
      }),
    );

    it.effect("ends, truncated, where the next position does not fit the resume token", () =>
      Effect.gen(function* () {
        const result = yield* walk({ 1: { rows: rowsFrom(1, 40), next: 10_000_000 } }, 100);

        expect(result).toMatchObject({
          seen: rowsFrom(1, 40).map((r) => r.iid),
          asked: [1],
          last: { truncated: true, continues: false },
        });
      }),
    );
  });
});
