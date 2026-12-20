import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { IssueTrackerKind } from "@t3tools/contracts";

import {
  ManagedForgeReadError,
  readOnlyManagedForgeReads,
  toIssueTrackerError,
  withinManagedBounds,
  type ManagedForgeReadFunction,
} from "./managedForgeReads.ts";

describe("managedForgeReads", () => {
  it.effect("refuses a function outside the read allowlist without sending it", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const reads = readOnlyManagedForgeReads({
        call: (functionId) => {
          sent.push(functionId);
          return Effect.succeed(null);
        },
      });

      // A write id reaching the port past the caller's types, as from a cast or loose config.
      const write = "gitlab::mr::merge" as ManagedForgeReadFunction;
      const error = yield* reads.call(write, {}).pipe(Effect.asVoid, Effect.flip);

      expect(error.reason).toBe("forbidden");
      expect(sent).toEqual([]);
    }),
  );

  it("bounds a read to its host and named repositories", () => {
    const bounds = { host: "GitLab.Example.Test", account: "work", repositories: ["group/app"] };

    expect(withinManagedBounds(bounds, { host: "gitlab.example.test" })).toBe(true);
    expect(
      withinManagedBounds(bounds, { host: "gitlab.example.test", repository: "group/app" }),
    ).toBe(true);
    expect(
      withinManagedBounds(bounds, { host: "gitlab.example.test", repository: "group/other" }),
    ).toBe(false);
    // iii compares repositories exactly, so T3 does too.
    expect(
      withinManagedBounds(bounds, { host: "gitlab.example.test", repository: "Group/App" }),
    ).toBe(false);
    expect(
      withinManagedBounds(bounds, { host: "gitlab.other.test", repository: "group/app" }),
    ).toBe(false);
  });

  it("keeps a refused read from disabling the whole issue tracker", () => {
    const error = toIssueTrackerError(
      IssueTrackerKind.make("gitlab"),
      "getIssue",
      new ManagedForgeReadError({ functionId: "gitlab::issue::view", reason: "forbidden" }),
    );

    expect(error.reason).toBe("failed");
  });
});
