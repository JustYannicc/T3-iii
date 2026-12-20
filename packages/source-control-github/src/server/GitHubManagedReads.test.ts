import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  fakeManagedForgeReads,
  readError,
} from "@t3tools/source-control-testing/fakeManagedForgeReads";

import { makeGitHubManagedIssues, makeGitHubManagedPullRequests } from "./GitHubManagedReads.ts";

const HOST = "github.com";
const REPO = "octo/app";
const AUTHOR = { login: "ada", name: "Ada", is_bot: false };
const target = { cwd: "/repo", host: HOST, repository: REPO };
const bounds = { host: HOST, account: "personal", repositories: [REPO] };

const PULL_REQUEST = {
  number: 5,
  title: "Fix crash",
  state: "OPEN",
  url: `https://${HOST}/${REPO}/pull/5`,
  author: AUTHOR,
  headRefName: "fix/crash",
  baseRefName: "main",
  isDraft: false,
  labels: [{ name: "bug", color: "d73a4a", description: "" }],
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-03T00:00:00Z",
  body: "Fixes it.",
  mergeable: "MERGEABLE",
  reviewDecision: "REVIEW_REQUIRED",
  additions: 3,
  deletions: 1,
  changedFiles: 1,
  mergedAt: null,
  closedAt: null,
};

function setup(answers: Parameters<typeof fakeManagedForgeReads>[0]) {
  const fake = fakeManagedForgeReads(answers);
  return {
    calls: fake.calls,
    issues: makeGitHubManagedIssues({ reads: fake.reads, bounds }),
    pullRequests: makeGitHubManagedPullRequests({ reads: fake.reads, bounds }),
  };
}

describe("GitHubManagedReads", () => {
  it.effect("reads a pull request with its checks from gh's own fields", () =>
    Effect.gen(function* () {
      const { pullRequests } = setup({
        "github::pr::view": () => ({ value: PULL_REQUEST }),
        "github::pr::checks": () => ({
          value: [
            { bucket: "pass", name: "test", state: "SUCCESS", link: "https://ci.example.test/1" },
            { bucket: "fail", name: "lint", state: "FAILURE", link: null },
          ],
        }),
      });

      const detail = yield* pullRequests.getChangeRequest({ ...target, number: 5 });

      expect(detail).toMatchObject({
        number: 5,
        state: "open",
        mergeability: "mergeable",
        reviewDecision: "review-required",
        mergedAt: null,
        checks: [
          { name: "test", status: "success" },
          { name: "lint", status: "failure" },
        ],
        viewerPermissions: { actions: [], comment: false },
      });
    }),
  );

  it.effect("shows checks it could not read as a placeholder, not as none", () =>
    Effect.gen(function* () {
      const { pullRequests } = setup({
        "github::pr::view": () => ({ value: PULL_REQUEST }),
        "github::pr::checks": () => readError("github::pr::checks", "unavailable"),
      });

      const detail = yield* pullRequests.getChangeRequest({ ...target, number: 5 });

      expect(detail.checks).toMatchObject([{ placeholder: true }]);
    }),
  );

  it.effect("pages a listing past gh's limit by reading one row beyond it", () =>
    Effect.gen(function* () {
      const rows = Array.from({ length: 31 }, (_, index) => ({
        ...PULL_REQUEST,
        number: index + 1,
      }));
      const { pullRequests, calls } = setup({ "github::pr::list": () => ({ value: rows }) });

      const page = yield* pullRequests.listChangeRequests({
        ...target,
        state: "open",
        involvement: "all",
        viewer: "ada",
        limit: 10,
        cursor: { updatedBefore: PULL_REQUEST.updatedAt, delivered: 20 },
      });

      expect(calls[0]?.input).toEqual({ repo: REPO, state: "open", limit: 31 });
      expect(page.items.map((item) => item.number)).toEqual([
        21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
      ]);
      expect(page).toMatchObject({ continues: true, cursorAdvance: 10 });
    }),
  );

  it.effect("refuses reads the worker lacks instead of answering them empty", () =>
    Effect.gen(function* () {
      const { pullRequests, issues, calls } = setup({});

      const activity = yield* pullRequests
        .getChangeRequestActivity({ ...target, number: 5 })
        .pipe(Effect.flip);
      const reviewing = yield* pullRequests
        .listChangeRequests({
          ...target,
          state: "open",
          involvement: "reviewing",
          viewer: "ada",
          limit: 10,
        })
        .pipe(Effect.flip);
      const viewer = yield* issues.getViewer({ cwd: "/repo", host: HOST }).pipe(Effect.flip);

      expect([activity.reason, reviewing.reason, viewer.reason]).toEqual([
        "failed",
        "failed",
        "failed",
      ]);
      expect(calls).toEqual([]);
    }),
  );

  it.effect("never sends free text, which could widen a read past the repository", () =>
    Effect.gen(function* () {
      const { issues, calls } = setup({ "github::issue::list": () => ({ value: [] }) });

      yield* issues.listIssues({
        cwd: "/repo",
        host: HOST,
        scope: REPO,
        involvement: "all",
        state: "open",
        limit: 10,
        sort: "updated",
        query: "repo:someone/else",
      });

      expect(calls[0]?.input).not.toHaveProperty("search");
      expect(issues.capabilities.search).toBe(false);
    }),
  );

  it.effect("maps a closed issue's reason and its comments", () =>
    Effect.gen(function* () {
      const { issues } = setup({
        "github::issue::view": () => ({
          value: {
            number: 9,
            title: "Old bug",
            state: "CLOSED",
            stateReason: "NOT_PLANNED",
            url: `https://${HOST}/${REPO}/issues/9`,
            author: AUTHOR,
            labels: [],
            assignees: [],
            createdAt: "2026-10-01T00:00:00Z",
            updatedAt: "2026-10-02T00:00:00Z",
            closedAt: "2026-10-02T00:00:00Z",
            body: "",
            comments: [
              { id: "IC_1", author: AUTHOR, body: "Won't fix.", createdAt: "2026-10-02T00:00:00Z" },
            ],
          },
        }),
      });

      const detail = yield* issues.getIssue({ cwd: "/repo", host: HOST, scope: REPO, key: "9" });

      expect(detail.state).toMatchObject({ category: "closed", closeReason: "not-planned" });
      expect(detail.comments).toMatchObject([{ id: "IC_1", body: "Won't fix." }]);
    }),
  );

  it.effect("refuses a host outside its bounds without asking iii", () =>
    Effect.gen(function* () {
      const { pullRequests, calls } = setup({});

      const error = yield* pullRequests
        .getDiff({ ...target, host: "ghe.example.test", number: 5 })
        .pipe(Effect.flip);

      expect(error.reason).toBe("forbidden");
      expect(calls).toEqual([]);
    }),
  );

  it.effect("refuses a bound on another host, which the worker would read on github.com", () =>
    Effect.gen(function* () {
      const fake = fakeManagedForgeReads({});
      const pullRequests = makeGitHubManagedPullRequests({
        reads: fake.reads,
        bounds: { host: "ghe.example.test", account: "work", repositories: [REPO] },
      });

      const error = yield* pullRequests
        .getDiff({ ...target, host: "ghe.example.test", number: 5 })
        .pipe(Effect.flip);

      expect(error.reason).toBe("forbidden");
      expect(fake.calls).toEqual([]);
      expect(pullRequests.servesHost?.("ghe.example.test")).toBe(false);
    }),
  );

  it.effect("never claims the end of a listing gh capped", () =>
    Effect.gen(function* () {
      const rows = Array.from({ length: 1000 }, (_, index) => ({
        ...PULL_REQUEST,
        number: index + 1,
      }));
      const { pullRequests, issues } = setup({
        "github::pr::list": () => ({ value: rows }),
        "github::issue::list": () => ({ value: [] }),
      });

      const page = yield* pullRequests.listChangeRequests({
        ...target,
        state: "open",
        involvement: "all",
        viewer: "ada",
        limit: 30,
        cursor: { updatedBefore: PULL_REQUEST.updatedAt, delivered: 980 },
      });

      expect(page.items).toHaveLength(20);
      expect(page).toMatchObject({ truncated: true, continues: false });
      expect(issues.capabilities.search).toBe(false);
    }),
  );
});
