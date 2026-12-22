import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpProviderSessions from "./McpProviderSessions.ts";
import { boundStaleReports } from "./mcpStartupReports.ts";

it.effect("a healthy server cannot clear a different project’s same-named MCP failure", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const instance = ProviderInstanceId.make("codex");
    const name = "docs";
    const a = ThreadId.make("a");
    const b = ThreadId.make("b");
    for (const threadId of [a, b]) {
      yield* sessions.set({
        environmentId: EnvironmentId.make("env"),
        threadId,
        providerSessionId: threadId,
        providerInstanceId: instance,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
        mcpProject: { id: ProjectId.make(`project-${threadId}`), servers: new Set([name]) },
        tools: {
          servers: [{ name, transport: { type: "stdio", command: "docs", args: [], env: [] } }],
          disabledSkills: [],
          fingerprint: threadId,
        },
      });
    }
    yield* sessions.reportStartup(a, instance, name, { canDisable: true });
    yield* sessions.reportStartup(b, instance, name, null);
    assert.deepEqual(
      (yield* sessions.startupFailures).map(({ definedBy, projectId }) => [definedBy, projectId]),
      [["project", ProjectId.make("project-a")]],
    );
    yield* sessions.reportStartup(a, instance, name, null);
    assert.deepEqual(yield* sessions.startupFailures, []);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect("threads sharing a server keep their own startup reports and sign-in", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const instance = ProviderInstanceId.make("codex");
    const name = "logs";
    const [a, b, c] = [ThreadId.make("a"), ThreadId.make("b"), ThreadId.make("c")];
    const signIn = (threadId: ThreadId) => ({
      threadId,
      providerThreadId: ProviderThreadId.make(`provider-${threadId}`),
    });
    const open = (threadId: ThreadId) =>
      sessions.set({
        environmentId: EnvironmentId.make("env"),
        threadId,
        providerSessionId: threadId,
        providerInstanceId: instance,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
        tools: {
          servers: [
            { name, transport: { type: "http", url: "https://logs.example/mcp", headers: [] } },
          ],
          disabledSkills: [],
          fingerprint: threadId,
        },
      });
    const shown = sessions.startupFailures.pipe(
      Effect.map((failures) => failures.map((failure) => failure.signIn?.threadId ?? null)),
    );
    yield* Effect.forEach([a, b, c], open, { discard: true });

    // B's failure without a sign-in leaves A's unresolved one in place.
    yield* sessions.reportStartup(a, instance, name, { canDisable: true, signIn: signIn(a) });
    yield* sessions.reportStartup(b, instance, name, { canDisable: true });
    assert.deepEqual(yield* shown, [a]);
    // B's success settles only B; A still needs its sign-in.
    yield* sessions.reportStartup(b, instance, name, null);
    assert.deepEqual(yield* shown, [a]);

    // A's session ends: still shown, but a live thread's sign-in wins over it.
    yield* sessions.clear(a);
    assert.deepEqual(yield* shown, [a]);
    yield* sessions.reportStartup(c, instance, name, { canDisable: true, signIn: signIn(c) });
    assert.deepEqual(yield* shown, [c]);
    // A stale report from the ended session doesn't take it back.
    yield* sessions.reportStartup(a, instance, name, { canDisable: true, signIn: signIn(a) });
    assert.deepEqual(yield* shown, [c]);

    // C's success settles C and what ended sessions left behind.
    yield* sessions.reportStartup(c, instance, name, null);
    assert.deepEqual(yield* sessions.startupFailures, []);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect("an ended session's failure stays shown until another thread's success", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const instance = ProviderInstanceId.make("codex");
    const [a, b] = [ThreadId.make("a"), ThreadId.make("b")];
    for (const threadId of [a, b]) {
      yield* sessions.set({
        environmentId: EnvironmentId.make("env"),
        threadId,
        providerSessionId: threadId,
        providerInstanceId: instance,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
      });
    }
    yield* sessions.reportStartup(a, instance, "logs", { canDisable: true });
    yield* sessions.clear(a);
    assert.lengthOf(yield* sessions.startupFailures, 1);
    yield* sessions.reportStartup(b, instance, "logs", null);
    assert.deepEqual(yield* sessions.startupFailures, []);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect("a thread's late report for its previous instance is stale", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const codex = ProviderInstanceId.make("codex");
    const claude = ProviderInstanceId.make("claudeAgent");
    const name = "logs";
    const [a, b] = [ThreadId.make("a"), ThreadId.make("b")];
    const open = (threadId: ThreadId, providerInstanceId: ProviderInstanceId) =>
      sessions.set({
        environmentId: EnvironmentId.make("env"),
        threadId,
        providerSessionId: `${threadId}-${providerInstanceId}`,
        providerInstanceId,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
      });
    const signIn = { threadId: a, providerThreadId: ProviderThreadId.make("provider-a") };
    yield* open(a, codex);
    yield* open(b, codex);
    yield* sessions.reportStartup(a, codex, name, { canDisable: true, signIn });
    // A switches to another instance: its old report is still shown, and another thread's
    // success on that instance settles it.
    yield* open(a, claude);
    assert.lengthOf(yield* sessions.startupFailures, 1);
    yield* sessions.reportStartup(b, codex, name, null);
    assert.deepEqual(yield* sessions.startupFailures, []);
    // A late report from A's old instance is shown, but settled the same way.
    yield* sessions.reportStartup(a, codex, name, { canDisable: true, signIn });
    assert.lengthOf(yield* sessions.startupFailures, 1);
    yield* sessions.reportStartup(b, codex, name, null);
    assert.deepEqual(yield* sessions.startupFailures, []);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

describe("stale startup reports stay bounded", () => {
  const instance = ProviderInstanceId.make("codex");
  const name = "logs";
  const project = ProjectId.make("project-p");
  const signIn = (threadId: ThreadId) => ({
    threadId,
    providerThreadId: ProviderThreadId.make(`provider-${threadId}`),
  });
  const open = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set({
        environmentId: EnvironmentId.make("env"),
        threadId,
        providerSessionId: `${threadId}-session`,
        providerInstanceId: instance,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
        mcpProject: { id: project, servers: new Set([name]) },
        tools: {
          servers: [{ name, transport: { type: "stdio", command: "logs", args: [], env: [] } }],
          disabledSkills: [],
          fingerprint: threadId,
        },
      });
    });
  const shown = Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    return (yield* sessions.startupFailures).map((failure) => [
      failure.definedBy,
      failure.signIn?.threadId ?? null,
    ]);
  });

  it("keeps every live report and only the newest stale ones", () => {
    const report = (id: string, live: boolean, withSignIn: boolean) => ({
      threadId: ThreadId.make(id),
      live,
      status: { canDisable: true, ...(withSignIn ? { signIn: signIn(ThreadId.make(id)) } : {}) },
    });
    const reports = [
      report("old-signed", false, true),
      report("live-a", true, true),
      report("new-signed", false, true),
      report("old", false, false),
      report("live-b", true, false),
      report("new", false, false),
    ];
    assert.deepEqual(
      boundStaleReports(reports).map((kept) => kept.threadId),
      ["live-a", "new-signed", "live-b", "new"],
    );
  });

  it.effect("a pruned stale sign-in isn't offered again after newer evidence", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const [a, b] = [ThreadId.make("a"), ThreadId.make("b")];
      for (const threadId of [a, b]) {
        yield* open(threadId);
        yield* sessions.reportStartup(threadId, instance, name, {
          canDisable: true,
          signIn: signIn(threadId),
        });
        yield* sessions.clear(threadId);
      }
      assert.deepEqual(yield* shown, [["project", b]]);
      // B reopens and fails without a sign-in: A's older stale sign-in was pruned, so none shows.
      yield* open(b);
      yield* sessions.reportStartup(b, instance, name, { canDisable: true });
      assert.deepEqual(yield* shown, [["project", null]]);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});

it.effect("a late report without a session is ignored, whatever rows exist", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const instance = ProviderInstanceId.make("codex");
    const name = "logs";
    const signIn = (threadId: ThreadId) => ({
      threadId,
      providerThreadId: ProviderThreadId.make(`provider-${threadId}`),
    });
    const open = (threadId: ThreadId, project: string | null, supplied = false) =>
      sessions.set({
        environmentId: EnvironmentId.make("env"),
        threadId,
        providerSessionId: `${threadId}-${project}`,
        providerInstanceId: instance,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
        ...(project === null
          ? {}
          : {
              mcpProject: {
                id: ProjectId.make(project),
                servers: new Set(supplied ? [name] : []),
              },
            }),
        ...(supplied
          ? {
              tools: {
                servers: [
                  { name, transport: { type: "stdio", command: "logs", args: [], env: [] } },
                ],
                disabledSkills: [],
                fingerprint: threadId,
              },
            }
          : {}),
      });
    const shown = Effect.map(sessions.startupFailures, (failures) =>
      failures.map((failure) => [
        failure.definedBy,
        failure.projectId,
        failure.canDisable,
        failure.signIn?.providerThreadId ?? null,
      ]),
    );
    const fail = (threadId: ThreadId, canDisable = true) =>
      sessions.reportStartup(threadId, instance, name, { canDisable, signIn: signIn(threadId) });

    // Closed before its first failure: the delayed one creates no row anywhere.
    const early = ThreadId.make("early");
    yield* open(early, "project-p", true);
    yield* sessions.clear(early);
    yield* fail(early);
    assert.deepEqual(yield* shown, []);

    // A failed with no project (say a settings read failed) and in project-p, then closed; B's
    // newer report prunes A's project one, so A's surviving report says nothing of the origin.
    const [seed, a, b] = ["seed", "a", "b"].map((id) => ThreadId.make(id)) as [
      ThreadId,
      ThreadId,
      ThreadId,
    ];
    for (const [threadId, project] of [
      [seed, "project-p"],
      [a, null],
      [a, "project-p"],
      [b, "project-p"],
    ] as const) {
      yield* open(threadId, project);
      yield* fail(threadId);
      yield* sessions.clear(threadId);
    }
    const before = yield* shown;
    yield* sessions.reportStartup(a, instance, name, null);
    assert.deepEqual(yield* shown, before);
    yield* fail(a, false);
    assert.deepEqual(yield* shown, before);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect("a thread's MCP sign-in stays until that thread recovers or is unloaded", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const instance = ProviderInstanceId.make("codex");
    const name = "docs";
    const [a, b] = [ThreadId.make("a"), ThreadId.make("b")];
    const signIn = (threadId: ThreadId) => ({
      canDisable: true,
      signIn: { threadId, providerThreadId: ProviderThreadId.make(`provider-${threadId}`) },
    });
    const open = (threadId: ThreadId) =>
      sessions.set({
        environmentId: EnvironmentId.make("env"),
        threadId,
        providerSessionId: threadId,
        providerInstanceId: instance,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
      });
    const signInThreads = sessions.startupFailures.pipe(
      Effect.map((failures) => failures.map((failure) => failure.signIn?.threadId ?? null)),
    );
    yield* open(a);
    yield* open(b);

    yield* sessions.reportStartup(a, instance, name, signIn(a));
    yield* sessions.reportStartup(b, instance, name, null);
    assert.deepEqual(yield* signInThreads, [a]);
    yield* sessions.reportStartup(b, instance, name, { canDisable: true });
    assert.deepEqual(yield* signInThreads, [a]);
    yield* sessions.reportStartup(b, instance, name, signIn(b));
    assert.deepEqual(yield* signInThreads, [b]);
    yield* sessions.reportStartup(b, instance, name, null);
    assert.deepEqual(yield* signInThreads, [a]);

    // Finishing one thread's sign-in settles that thread only, shown or not.
    const signedIn = (threadId: ThreadId) =>
      sessions.clearStartupFailures((entry) => entry.signIn?.threadId === threadId);
    yield* sessions.reportStartup(b, instance, name, signIn(b));
    yield* signedIn(b);
    assert.deepEqual(yield* signInThreads, [a]);
    yield* sessions.reportStartup(b, instance, name, signIn(b));
    yield* signedIn(a);
    assert.deepEqual(yield* signInThreads, [b]);
    yield* sessions.reportStartup(b, instance, name, null);
    assert.deepEqual(yield* signInThreads, []);
    yield* sessions.reportStartup(a, instance, name, signIn(a));

    // The row is never left with a thread that has gone.
    yield* sessions.reportStartup(b, instance, name, signIn(b));
    yield* sessions.clear(b);
    yield* sessions.reportStartup(a, instance, name, signIn(a));
    assert.deepEqual(yield* signInThreads, [a]);
    yield* open(b);
    yield* sessions.reportStartup(b, instance, name, signIn(b));
    yield* sessions.clear(a);
    yield* signedIn(b);
    assert.deepEqual(yield* signInThreads, []);
    yield* open(a);
    yield* sessions.reportStartup(a, instance, name, signIn(a));

    // Reopening is not recovery, and an unloaded thread starts over with the next process.
    yield* sessions.clear(a);
    yield* open(a);
    assert.deepEqual(yield* signInThreads, [a]);
    yield* sessions.clear(a);
    yield* sessions.reportStartup(b, instance, name, null);
    assert.deepEqual(yield* signInThreads, []);
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);

describe("McpProviderSessions tool results", () => {
  const threadId = ThreadId.make("thread-tool-results");

  it.effect(
    "requires exact (tool, input, output) match when reported and refuses ambiguous differing outputs",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "A" },
          { isError: true },
        );
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "B" },
          { sentMessage: "B" },
        );

        // A reported error for input B must not drain A's error or B's success.
        assert.strictEqual(
          yield* sessions.takeToolResult(
            threadId,
            "send_to_user",
            { message: "B" },
            { isError: true },
          ),
          undefined,
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(
            threadId,
            "send_to_user",
            { message: "A" },
            { isError: true },
          ),
          { isError: true },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "B" }),
          { sentMessage: "B" },
        );

        // Identical inputs with identical outputs are interchangeable.
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "Same" },
          { sentMessage: "Same" },
        );
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "Same" },
          { sentMessage: "Same" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Same" }),
          { sentMessage: "Same" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Same" }),
          { sentMessage: "Same" },
        );

        // Identical inputs with differing outputs stay unclaimed on input-only lookup.
        yield* sessions.recordToolResult(
          threadId,
          "delegate_task",
          { task: "Audit" },
          { taskId: "task-1" },
        );
        yield* sessions.recordToolResult(
          threadId,
          "delegate_task",
          { task: "Audit" },
          { taskId: "task-2" },
        );
        assert.strictEqual(
          yield* sessions.takeToolResult(threadId, "delegate_task", { task: "Audit" }),
          undefined,
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(
            threadId,
            "delegate_task",
            { task: "Audit" },
            { taskId: "task-2" },
          ),
          { taskId: "task-2" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "delegate_task", { task: "Audit" }),
          { taskId: "task-1" },
        );
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("the count limit never hands one call its sibling's output", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      for (const taskId of ["task-1", "task-2"]) {
        yield* sessions.recordToolResult(threadId, "delegate_task", { task: "Audit" }, { taskId });
      }
      for (let i = 2; i < 65; i++) {
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: `Note ${i}` },
          { sentMessage: `Note ${i}` },
        );
      }
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "delegate_task", { task: "Audit" }),
        undefined,
      );
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("drops stale-session writes and clears unconsumed results on clearToolResults", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set({
        environmentId: EnvironmentId.make("env-tool-results"),
        threadId,
        providerSessionId: "session-2",
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
      });
      // A handler finishing for replaced session-1 must not populate session-2.
      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Old" },
        { sentMessage: "Old" },
        { providerSessionId: "session-1" },
      );
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Old" }),
        undefined,
      );

      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Current" },
        { sentMessage: "Current" },
        { providerSessionId: "session-2" },
      );
      const turn1Epoch = yield* sessions.toolResultEpoch(threadId);
      yield* sessions.clearToolResults(threadId);
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Current" }),
        undefined,
      );

      // A handler started in turn 1 that finishes after turn cleanup must not populate turn 2,
      // even when the same provider session is reused.
      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Late from turn 1" },
        { sentMessage: "Late from turn 1" },
        { providerSessionId: "session-2", epoch: turn1Epoch },
      );
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Late from turn 1" }),
        undefined,
      );
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});

describe("McpProviderSessions approval requests", () => {
  const threadId = ThreadId.make("thread-approval-requests");
  const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
  const makeSession = (providerSessionId: string) => ({
    environmentId: EnvironmentId.make("env-approval-requests"),
    threadId,
    providerSessionId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer token",
    browserToolsAvailable: false,
  });

  it.effect("keeps what a thread was asked until it is answered, per thread and message", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const asked = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
      });

      assert.deepInclude(yield* sessions.findApprovalRequest(threadId, "Push tools?"), {
        message: "Push tools?",
        pushHooks,
      });
      // Showing the request does not end it.
      assert.isDefined(yield* sessions.findApprovalRequest(threadId, "Push tools?"));
      assert.isUndefined(yield* sessions.findApprovalRequest(threadId, "Push tools!"));
      assert.isUndefined(
        yield* sessions.findApprovalRequest(ThreadId.make("another-thread"), "Push tools?"),
      );

      yield* sessions.forgetApprovalRequest(threadId, asked);
      assert.isUndefined(yield* sessions.findApprovalRequest(threadId, "Push tools?"));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("keeps the person's answer with the requests that ask that message, once", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const tools = yield* sessions.recordApprovalRequest(threadId, {
        message: "Push tools?",
        pushHooks,
        state: "digest-1 1",
      });
      const docs = yield* sessions.recordApprovalRequest(threadId, { message: "Push docs?" });
      const elsewhere = yield* sessions.recordApprovalRequest(ThreadId.make("another-thread"), {
        message: "Push tools?",
      });

      yield* sessions.answerApprovalRequests(threadId, "Push tools?", true);
      // The first answer stands.
      yield* sessions.answerApprovalRequests(threadId, "Push tools?", false);
      // Asked after the answer: not answered by it.
      const later = yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?" });

      assert.deepInclude(yield* sessions.takeApprovalRequest(threadId, tools), {
        approved: true,
        state: "digest-1 1",
      });
      assert.isUndefined(yield* sessions.takeApprovalRequest(threadId, tools));
      assert.notProperty(yield* sessions.takeApprovalRequest(threadId, docs), "approved");
      assert.notProperty(yield* sessions.takeApprovalRequest(threadId, later), "approved");
      assert.notProperty(
        yield* sessions.takeApprovalRequest(ThreadId.make("another-thread"), elsewhere),
        "approved",
      );
      // A request is taken from its own thread only.
      assert.isUndefined(yield* sessions.takeApprovalRequest(threadId, elsewhere));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("an answer does not outlive the thread's session", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set(makeSession("provider-session-1"));
      const asked = yield* sessions.recordApprovalRequest(threadId, { message: "Push tools?" });
      yield* sessions.answerApprovalRequests(threadId, "Push tools?", true);
      yield* sessions.set(makeSession("provider-session-2"));
      assert.isUndefined(yield* sessions.takeApprovalRequest(threadId, asked));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});
