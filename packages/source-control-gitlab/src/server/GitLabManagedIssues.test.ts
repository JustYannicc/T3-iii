import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  fakeManagedForgeReads,
  readError,
} from "@t3tools/source-control-testing/fakeManagedForgeReads";

import type { GitLabWorkerCapabilities } from "./gitLabManagedJson.ts";
import { makeGitLabManagedIssues } from "./GitLabManagedIssues.ts";

const HOST = "gitlab.example.test";
const PROJECT = "group/app";
const USER = { id: 1, name: "Ada", username: "ada", web_url: `https://${HOST}/ada` };
const target = { cwd: "/repo", host: HOST, scope: PROJECT };

const ISSUE = {
  assignees: [USER],
  author: USER,
  confidential: false,
  created_at: "2026-11-01T00:00:00Z",
  description: "Steps to reproduce.",
  id: 900,
  iid: 7,
  labels: ["bug"],
  project_id: 3,
  state: "opened",
  title: "Crash on save",
  updated_at: "2026-11-02T00:00:00Z",
  user_notes_count: 1,
  web_url: `https://${HOST}/${PROJECT}/-/issues/7`,
};

function issues(
  answers: Parameters<typeof fakeManagedForgeReads>[0],
  capabilities?: GitLabWorkerCapabilities,
) {
  const fake = fakeManagedForgeReads(answers);
  return {
    calls: fake.calls,
    tracker: makeGitLabManagedIssues({
      reads: fake.reads,
      bounds: { host: HOST, account: "work", repositories: [PROJECT] },
      ...(capabilities === undefined ? {} : { capabilities }),
    }),
  };
}

describe("GitLabManagedIssues", () => {
  it.effect("reads an issue with its conversation as the bounded account", () =>
    Effect.gen(function* () {
      const { tracker, calls } = issues({
        "gitlab::issue::view": () => ISSUE,
        "gitlab::issue::notes": () => ({
          notes: [
            {
              author: USER,
              body: "Seen it too.",
              created_at: ISSUE.updated_at,
              id: 1,
              system: false,
            },
            { author: USER, body: "closed", created_at: ISSUE.updated_at, id: 2, system: true },
          ],
        }),
      });

      const detail = yield* tracker.getIssue({ ...target, key: "7" });

      expect(detail).toMatchObject({
        key: "7",
        title: "Crash on save",
        body: "Steps to reproduce.",
        comments: [{ id: "1", body: "Seen it too." }],
        commentsCursor: null,
        viewerPermissions: { setState: false, comment: false, edit: false },
      });
      expect(calls.map((call) => call.input.account)).toEqual(["work", "work"]);
    }),
  );

  it.effect("marks a conversation it could not read rather than showing it empty", () =>
    Effect.gen(function* () {
      const { tracker } = issues({
        "gitlab::issue::view": () => ISSUE,
        "gitlab::issue::notes": () => readError("gitlab::issue::notes", "withheld"),
      });

      const detail = yield* tracker.getIssue({ ...target, key: "7" });

      expect(detail.commentsUnavailable).toBe(true);
    }),
  );

  it.effect("fails a listing iii could not answer instead of returning no issues", () =>
    Effect.gen(function* () {
      const { tracker } = issues({
        "gitlab::issue::list": () => readError("gitlab::issue::list", "unauthenticated"),
      });

      const error = yield* tracker
        .listIssues({ ...target, involvement: "all", state: "open", limit: 20, sort: "updated" })
        .pipe(Effect.flip);

      expect(error.reason).toBe("unauthenticated");
    }),
  );

  it.effect("refuses a listing it cannot narrow instead of answering it empty", () =>
    Effect.gen(function* () {
      const { tracker, calls } = issues({});

      const error = yield* tracker
        .listIssues({
          ...target,
          involvement: "mentioned",
          viewer: "ada",
          state: "open",
          limit: 20,
          sort: "updated",
        })
        .pipe(Effect.flip);

      expect(error.reason).toBe("failed");
      expect(calls).toEqual([]);
    }),
  );

  it.effect("opens on the newest comments and pages back past system-only pages", () =>
    Effect.gen(function* () {
      // The worker pages oldest first: 100 early system notes, then 105 comments.
      const at = (day: number, index: number) =>
        `2026-01-0${day}T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}Z`;
      const notes = [
        ...Array.from({ length: 100 }, (_, index) => ({
          author: USER,
          body: "changed the description",
          created_at: at(1, index),
          id: index + 1,
          system: true,
        })),
        ...Array.from({ length: 150 }, (_, index) => ({
          author: USER,
          body: `Comment ${index + 1}`,
          created_at: at(2, index),
          id: 1000 + index,
          system: false,
        })),
        ...Array.from({ length: 100 }, (_, index) => ({
          author: USER,
          body: "added 1 commit",
          created_at: at(3, index),
          id: 5000 + index,
          system: true,
        })),
      ];
      const { tracker } = issues({
        "gitlab::issue::view": () => ISSUE,
        "gitlab::issue::notes": (input) => {
          const page = Number(input.page);
          return {
            notes: notes.slice((page - 1) * 100, page * 100),
            next_page: page * 100 < notes.length ? page + 1 : null,
          };
        },
      });

      const detail = yield* tracker.getIssue({ ...target, key: "7" });

      expect(detail.comments.at(-1)?.body).toBe("Comment 150");
      expect(detail.comments[0]?.body).toBe("Comment 1");
      expect(detail.commentsCursor).toBeNull();
    }),
  );

  it.effect("pages back to older comments without repeating or skipping any", () =>
    Effect.gen(function* () {
      const comment = (id: number) => ({
        author: USER,
        body: `Comment ${id}`,
        created_at: ISSUE.updated_at,
        id,
        system: false,
      });
      const pages = [
        Array.from({ length: 100 }, (_, index) => comment(index + 1)),
        Array.from({ length: 100 }, () => ({ ...comment(0), system: true, body: "closed" })),
        Array.from({ length: 100 }, (_, index) => comment(101 + index)),
        [comment(201)],
      ];
      const { tracker } = issues({
        "gitlab::issue::view": () => ISSUE,
        "gitlab::issue::notes": (input) => {
          const page = Number(input.page);
          return { notes: pages[page - 1], next_page: page < pages.length ? page + 1 : null };
        },
      });

      const detail = yield* tracker.getIssue({ ...target, key: "7" });
      expect(detail.comments.map((c) => c.id)).toEqual(
        Array.from({ length: 101 }, (_, index) => String(101 + index)),
      );
      expect(detail.commentsCursor).toMatch(/^1\./);

      const older = yield* tracker.getComments({
        ...target,
        key: "7",
        cursor: detail.commentsCursor!,
      });
      expect(older.comments.map((c) => c.id)).toEqual(
        Array.from({ length: 100 }, (_, index) => String(index + 1)),
      );
      expect(older.nextCursor).toBeNull();
    }),
  );

  it.effect("marks a conversation too long to reach its newest comments as unavailable", () =>
    Effect.gen(function* () {
      const { tracker } = issues({
        "gitlab::issue::view": () => ISSUE,
        "gitlab::issue::notes": (input) => ({ notes: [], next_page: Number(input.page) + 1 }),
      });

      const detail = yield* tracker.getIssue({ ...target, key: "7" });

      expect(detail).toMatchObject({
        comments: [],
        commentsCursor: null,
        commentsUnavailable: true,
      });
    }),
  );
  describe("with a worker that orders notes", () => {
    const note = (id: number) => ({
      author: USER,
      body: `Comment ${id}`,
      created_at: `2026-11-0${Math.floor(id / 100) + 1}T00:00:${String(id % 60).padStart(2, "0")}Z`,
      id,
      system: false,
    });
    // 150 comments, served newest first in pages of 100 as `sort: "desc"` asks.
    const newestFirst = Array.from({ length: 150 }, (_, index) => note(150 - index));
    const pageOf = (input: Readonly<Record<string, unknown>>) => {
      const page = Number(input.page);
      return {
        notes: newestFirst.slice((page - 1) * 100, page * 100),
        next_page: page * 100 < newestFirst.length ? page + 1 : null,
      };
    };
    const ids = (comments: ReadonlyArray<{ readonly id: string }>) =>
      comments.map((comment) => Number(comment.id));

    it.effect("opens on the newest comments in order and pages back through older ones", () =>
      Effect.gen(function* () {
        const { tracker, calls } = issues(
          { "gitlab::issue::view": () => ISSUE, "gitlab::issue::notes": pageOf },
          { noteOrder: true },
        );

        const detail = yield* tracker.getIssue({ ...target, key: "7" });
        const older = yield* tracker.getComments({
          ...target,
          key: "7",
          cursor: detail.commentsCursor!,
        });

        expect(ids(detail.comments)).toEqual(Array.from({ length: 100 }, (_, i) => 51 + i));
        expect(ids(older.comments)).toEqual(Array.from({ length: 50 }, (_, i) => 1 + i));
        expect(older.nextCursor).toBeNull();
        expect(
          calls.find((call) => call.functionId === "gitlab::issue::notes")?.input,
        ).toMatchObject({ sort: "desc", activity_filter: "only_comments", page: 1 });
      }),
    );

    it.effect("fails rather than show a later page that repeats the one before", () =>
      Effect.gen(function* () {
        const { tracker } = issues(
          {
            "gitlab::issue::view": () => ISSUE,
            "gitlab::issue::notes": () => ({ notes: newestFirst.slice(0, 100), next_page: 2 }),
          },
          { noteOrder: true },
        );

        const detail = yield* tracker.getIssue({ ...target, key: "7" });
        const error = yield* tracker
          .getComments({ ...target, key: "7", cursor: detail.commentsCursor! })
          .pipe(Effect.flip);

        expect(error.reason).toBe("failed");
      }),
    );

    it.effect("refuses a cursor handed out for the other order", () =>
      Effect.gen(function* () {
        const { tracker, calls } = issues({}, { noteOrder: true });

        const error = yield* tracker
          .getComments({ ...target, key: "7", cursor: "2" })
          .pipe(Effect.flip);

        expect(error.reason).toBe("not-found");
        expect(calls).toEqual([]);
      }),
    );
  });

  it.effect("marks the conversation unavailable when an unordered walk repeats a page", () =>
    Effect.gen(function* () {
      const page = Array.from({ length: 100 }, (_, index) => ({
        author: USER,
        body: `Comment ${index}`,
        created_at: ISSUE.updated_at,
        id: index + 1,
        system: false,
      }));
      const { tracker } = issues({
        "gitlab::issue::view": () => ISSUE,
        "gitlab::issue::notes": (input) => ({ notes: page, next_page: Number(input.page) + 1 }),
      });

      const detail = yield* tracker.getIssue({ ...target, key: "7" });

      expect(detail).toMatchObject({ comments: [], commentsUnavailable: true });
    }),
  );

  it.effect("orders a listing by update only where the worker can", () =>
    Effect.gen(function* () {
      const listing = { ...target, involvement: "all", state: "open", limit: 20 } as const;
      const answers = { "gitlab::issue::list": () => ({ issues: [ISSUE] }) };
      const ordered = issues(answers, { listOrder: true });
      const unordered = issues(answers);

      yield* ordered.tracker.listIssues({ ...listing, sort: "updated" });
      yield* ordered.tracker.listIssues({ ...listing, sort: "created" });
      yield* unordered.tracker.listIssues({ ...listing, sort: "updated" });

      expect(ordered.calls.map((call) => [call.input.order_by, call.input.sort])).toEqual([
        ["updated_at", "desc"],
        ["created_at", "desc"],
      ]);
      expect(unordered.calls[0]?.input).not.toHaveProperty("order_by");
    }),
  );

  it.effect("fails a listing page that repeats the one before", () =>
    Effect.gen(function* () {
      const rows = Array.from({ length: 20 }, (_, index) => ({ ...ISSUE, iid: index + 1 }));
      const { tracker } = issues({ "gitlab::issue::list": () => ({ issues: rows, next_page: 2 }) });
      const listing = {
        ...target,
        involvement: "all",
        state: "open",
        limit: 20,
        sort: "updated",
      } as const;

      const first = yield* tracker.listIssues(listing);
      const error = yield* tracker
        .listIssues({ ...listing, cursor: first.nextCursor! })
        .pipe(Effect.flip);

      expect(error.reason).toBe("failed");
    }),
  );

  it.effect("lets a short page match its neighbour when the list moved between reads", () =>
    Effect.gen(function* () {
      // Limit 1: a new issue on top pushes the one already shown onto the next page.
      const { tracker } = issues({
        "gitlab::issue::list": () => ({ issues: [ISSUE], next_page: 2 }),
      });
      const listing = {
        ...target,
        involvement: "all",
        state: "open",
        limit: 1,
        sort: "updated",
      } as const;

      const first = yield* tracker.listIssues(listing);
      const second = yield* tracker.listIssues({ ...listing, cursor: first.nextCursor! });

      expect(second.items.map((issue) => issue.key)).toEqual(["7"]);
    }),
  );
});
