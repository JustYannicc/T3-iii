import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  getPullRequestReviewStore,
  type PendingReviewComment,
  pullRequestReviewKey,
} from "./pullRequestReviewStore";
import { createMemoryStorage } from "../../lib/storage";

const environmentId = EnvironmentId.make("server-a");
const storageKey = `t3code:pull-request-review-drafts:v2:${environmentId}`;
const reviewStore = getPullRequestReviewStore(environmentId);

function comment(id: string, body = id): PendingReviewComment {
  return { id, body, path: "src/app.ts", position: { kind: "added", newLine: 1 } };
}

describe("pull request review drafts", () => {
  beforeEach(() => {
    reviewStore.setState({ drafts: {}, summaries: {}, commentBodies: {} });
  });

  it("removes only the line comments included in a submitted snapshot", () => {
    const store = reviewStore.getState();
    store.addComment("review-a", comment("submitted"));
    const submittedIds = reviewStore.getState().drafts["review-a"]?.map((entry) => entry.id) ?? [];

    reviewStore.getState().addComment("review-a", comment("added-in-flight"));
    reviewStore.getState().removeComments("review-a", submittedIds);

    expect(reviewStore.getState().drafts["review-a"]).toEqual([comment("added-in-flight")]);
  });

  it("does not clear a summary revised while submission is in flight", () => {
    const store = reviewStore.getState();
    store.setSummary("review-a", "Submitted body");
    reviewStore.getState().setSummary("review-a", "Revised body");
    reviewStore.getState().clearSummary("review-a", "Submitted body");

    expect(reviewStore.getState().summaries["review-a"]).toBe("Revised body");
  });

  it("keeps drafts for the same PR on different servers separate across a reload and late submission", async () => {
    const otherId = EnvironmentId.make("server-b");
    const key = pullRequestReviewKey({
      projectId: ProjectId.make("shared"),
      host: "github.com",
      repository: "owner/repo",
      number: 7,
    });
    const legacyKey = "t3code:pull-request-review-drafts:v1";
    const legacy = JSON.stringify({
      state: {
        drafts: { [key]: [comment("old")] },
        summaries: { [key]: "old" },
        commentBodies: { [key]: "old" },
      },
      version: 0,
    });
    const storage = createMemoryStorage();
    storage.setItem(legacyKey, legacy);
    vi.stubGlobal("localStorage", storage);
    vi.resetModules();
    try {
      const { getPullRequestReviewStore: open } = await import("./pullRequestReviewStore");
      const a = open(environmentId).getState();
      expect([a.drafts, a.summaries, a.commentBodies]).toEqual([{}, {}, {}]);
      a.addComment(key, comment("submitted"));
      a.setSummary(key, "Summary");
      a.setCommentBody(key, "Comment");
      const b = open(otherId).getState();
      expect([b.drafts, b.summaries, b.commentBodies]).toEqual([{}, {}, {}]);
      b.addComment(key, comment("pending"));
      b.setSummary(key, "Summary");
      b.setCommentBody(key, "Comment");
      a.removeComments(key, ["submitted"]);
      a.clearSummary(key, "Summary");
      a.clearCommentBody(key, "Comment");
      open(environmentId).getState().setSummary(key, "Next review");

      vi.resetModules();
      const { getPullRequestReviewStore: reload } = await import("./pullRequestReviewStore");
      expect(reload(otherId).getState()).toMatchObject({
        drafts: { [key]: [comment("pending")] },
        summaries: { [key]: "Summary" },
        commentBodies: { [key]: "Comment" },
      });
      const again = reload(environmentId).getState();
      expect([again.drafts, again.summaries, again.commentBodies]).toEqual([
        {},
        { [key]: "Next review" },
        {},
      ]);
      expect(storage.getItem(legacyKey)).toBe(legacy);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("syncs review drafts across tabs without overwriting another tab's saves", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const thisTab = (await import("./pullRequestReviewStore")).getPullRequestReviewStore(
        environmentId,
      );
      vi.resetModules();
      const otherTab = (await import("./pullRequestReviewStore")).getPullRequestReviewStore(
        environmentId,
      );

      otherTab.getState().addComment("review-b", comment("from-b"));
      otherTab.getState().setSummary("review-b", "Summary B");
      otherTab.getState().setCommentBody("review-b", "Comment B");
      window.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey }));

      thisTab.getState().setCommentBody("review-a", "Comment A");

      const saved = JSON.parse(String(sharedStorage.getItem(storageKey))) as {
        state: unknown;
      };
      expect(saved.state).toEqual({
        drafts: { "review-b": [comment("from-b")] },
        summaries: { "review-b": "Summary B" },
        commentBodies: { "review-b": "Comment B", "review-a": "Comment A" },
      });

      sharedStorage.removeItem(storageKey);
      window.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      const cleared = thisTab.getState();
      expect({
        drafts: cleared.drafts,
        summaries: cleared.summaries,
        commentBodies: cleared.commentBodies,
      }).toEqual({ drafts: {}, summaries: {}, commentBodies: {} });
      expect(sharedStorage.getItem(storageKey)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  const unknownComment = { ...comment("unknown"), position: { kind: "added", newLine: null } };
  const partlyRestorable = JSON.stringify({
    state: {
      drafts: { "review-a": [comment("kept"), unknownComment] },
      summaries: { "review-a": "Summary A" },
      commentBodies: {},
    },
    version: 0,
  });
  const malformedCollection = JSON.stringify({
    state: { drafts: null, summaries: { "review-a": "Summary A" }, commentBodies: {} },
    version: 0,
  });
  const unreadableSummary = JSON.stringify({
    state: { drafts: {}, summaries: { "review-a": { text: "unsent" } }, commentBodies: {} },
    version: 0,
  });
  const versionless = JSON.stringify({
    state: { drafts: {}, summaries: { "review-a": "Summary A" }, commentBodies: {} },
  });
  const otherVersion = JSON.stringify({ state: { reviews: [] }, version: 2 });

  it.each([
    {
      name: "writes back a comment it could not restore",
      stored: partlyRestorable,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: { "review-a": [comment("kept")] },
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [{ drafts: { "review-a": [unknownComment] } }],
        },
        version: 0,
      },
    },
    {
      name: "keeps a summary it could not restore when that pull request is edited",
      stored: unreadableSummary,
      edit: "review-a",
      room: 1000,
      restored: {},
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary B" },
          commentBodies: {},
          unrestored: [{ summaries: { "review-a": { text: "unsent" } } }],
        },
        version: 0,
      },
    },
    {
      name: "restores a value stored without a version",
      stored: versionless,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
        },
        version: 0,
      },
    },
    {
      name: "keeps the drafts beside a collection it could not restore",
      stored: malformedCollection,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [{ drafts: null }],
        },
        version: 0,
      },
    },
    {
      name: "writes back a value of another version",
      stored: otherVersion,
      room: 1000,
      restored: {},
      saved: {
        state: {
          drafts: {},
          summaries: { "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [otherVersion],
        },
        version: 0,
      },
    },
    {
      name: "leaves the stored value alone when storage has no room for both",
      stored: partlyRestorable,
      room: 10,
      restored: { "review-a": "Summary A" },
      saved: JSON.parse(partlyRestorable) as unknown,
    },
  ])("saving a draft $name", async ({ stored, edit = "review-b", room, restored, saved }) => {
    const values = new Map([[storageKey, stored]]);
    const quota = stored.length + room;
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => {
        if (value.length > quota) throw new Error("QuotaExceededError");
        values.set(name, value);
      },
      removeItem: (name: string) => void values.delete(name),
    });
    vi.resetModules();
    try {
      const store = (await import("./pullRequestReviewStore")).getPullRequestReviewStore(
        environmentId,
      );
      expect(store.getState().summaries).toEqual(restored);
      store.getState().setSummary(edit, "Summary B");

      expect(store.getState().summaries[edit]).toBe("Summary B");
      expect([...values.keys()]).toEqual([storageKey]);
      expect(JSON.parse(String(values.get(storageKey)))).toEqual(saved);

      vi.resetModules();
      const reloaded = (await import("./pullRequestReviewStore")).getPullRequestReviewStore(
        environmentId,
      );
      const kept = room > 100 ? { ...restored, [edit]: "Summary B" } : restored;
      expect(reloaded.getState().summaries).toEqual(kept);
      reloaded.getState().setSummary(edit, "Summary B");
      expect(JSON.parse(String(values.get(storageKey)))).toEqual(saved);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
