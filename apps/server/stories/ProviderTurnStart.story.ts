import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { StepFailed } from "../testkit/story/Report.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { type CommandBuilder, projectionOf } from "../testkit/story/ThreadCommands.ts";

describe("Spec: Provider turn startup", () => {
  const story = Story.make({
    name: "provider-turn-start",
    providers: { codex: { supportsResumeTurn: true } },
  });

  it.effect.each([true, false])(
    "continues the original request with native acceptance = %s",
    (accepted) => {
      const thread = Thread.ref("manual-continuation");
      return story(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Original request")),
        Story.call(Provider.startTurn, { threadId: thread, text: "Original request" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnInterrupted(thread, accepted ? {} : { promptDropped: true })),
        Story.runs(thread, ["interrupted"]),

        Story.when(Thread.continue(thread)),
        accepted
          ? [
              Story.call(Provider.resumeTurn, { threadId: thread }),
              Story.succeed(Provider.resumeTurn),
              Story.emit(Provider.turnRunning(thread)),
            ]
          : Story.turnStarts(thread, /Original request$/),
        Story.runs(thread, ["interrupted", "running"]),
      );
    },
  );

  it.effect("resends a message that failed on a missing workspace once the thread moves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-moved-" });
      const thread = Thread.ref("missing-workspace");
      yield* story(
        Story.when(Thread.create(thread, { worktreePath: `${cwd}/removed` })),
        Story.when(Thread.send(thread, "Original request")),
        Story.runs(thread, ["failed"]),

        Story.when(Thread.updateMetadata(thread, { worktreePath: cwd })),
        Story.when(Thread.continue(thread)),
        Story.call(Provider.startTurn, { threadId: thread, text: /Original request$/, cwd }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.runs(thread, ["failed", "running"]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("gives actionable guidance when native resume needs a new message", () => {
    const thread = Thread.ref("resume-unsupported");
    return Story.make({ name: "resume-unsupported" })(
      Story.runningTurn(thread, "Original request"),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.continue(thread)),
      Story.runs(thread, ["interrupted", "failed"]),
      Story.projection(thread, ({ turnItems }) => {
        const error = turnItems.findLast((item) => item.type === "error");
        assert.equal(
          error?.failure?.message,
          "This provider cannot resume without a new message. Send a message to continue.",
        );
      }),
    );
  });

  it.effect("uses the new steering instruction when a manual continuation is restarted", () => {
    const thread = Thread.ref("steered-continuation");
    return story(
      Story.runningTurn(thread, "Original request"),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.continue(thread)),
      Story.call(Provider.resumeTurn, { threadId: thread }),
      Story.succeed(Provider.resumeTurn),
      Story.emit(Provider.turnRunning(thread)),

      Story.when(Thread.restart(thread, "New steering instruction")),
      Story.turnInterrupts(thread),
      Story.turnStarts(thread, "New steering instruction"),
      Story.projection(thread, ({ attempts }) => {
        assert.equal(attempts.at(-1)?.reason, "steering_restart");
      }),
    );
  });

  it.effect("carries side-chat context past a rejected prompt and delivers it once", () => {
    const parent = Thread.ref("parent");
    const side = Thread.ref("side");
    return story(
      Story.runningTurn(parent, "Investigate the workspace"),
      Story.emit(Provider.assistantMessage(parent, "SIDE_CHAT_FINDING")),
      Story.when(Thread.fork(parent, side, { sideChat: true })),

      Story.when(Thread.send(side, "First question")),
      Story.call(Provider.startTurn, {
        threadId: side,
        text: /SIDE_CHAT_FINDING[\s\S]*First question/,
      }),
      Story.fail(
        Provider.startTurn,
        Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
      ),
      Story.runs(side, ["failed"]),
      Story.projection(side, ({ contextHandoffs }) => {
        assert.lengthOf(contextHandoffs, 1);
        assert.isUndefined(contextHandoffs[0]?.delivery);
      }),

      Story.when(Thread.send(side, "Second question")),
      Story.turnStarts(side, /SIDE_CHAT_FINDING[\s\S]*Second question/),
      Story.emit(Provider.turnCompleted(side)),
      Story.projection(side, ({ contextHandoffs, runs }) => {
        assert.equal(contextHandoffs[0]?.delivery?.status, "inline");
        assert.equal(contextHandoffs[0]?.delivery?.runId, runs[1]?.id);
      }),

      Story.when(Thread.send(side, "Follow-up without copied context")),
      Story.turnStarts(side, "Follow-up without copied context"),
    );
  });

  it.effect.each([true, false])(
    "uses the last kept fork boundary while the parent is busy (native capability = %s)",
    (canForkWhileSourceRunning) => {
      const forkStory = Story.make({
        name: "busy-parent-fork",
        providers: {
          codex: { capabilities: { threads: { canForkWhileSourceRunning } } },
        },
      });
      const parent = Thread.ref("fork-parent");
      const child = Thread.ref("fork-child");
      return forkStory(
        Story.runningTurn(parent, "KEPT_PROMPT"),
        Story.emit(Provider.assistantMessage(parent, "KEPT_HISTORY")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "DISCARDED_PROMPT")),
        Story.turnStarts(parent, "DISCARDED_PROMPT"),
        Story.emit(Provider.assistantMessage(parent, "DISCARDED_HISTORY")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: parent }),
        Story.succeed(Provider.rollbackThread),

        Story.when(Thread.fork(parent, child)),
        Story.when(
          Thread.send(child, "Continue from the fork"),
          Thread.send(parent, "CURRENT_PARENT_WORK"),
        ),
        canForkWhileSourceRunning
          ? [
              Story.call(Provider.forkThread, {
                threadId: child,
                sourceTurnOrdinal: 1,
                sourceTurnOrdinals: [1],
              }),
              Story.succeed(Provider.forkThread),
              ...Story.turnStarts(child, "Continue from the fork"),
            ]
          : Story.turnStarts(
              child,
              /^(?![\s\S]*(?:DISCARDED_HISTORY|CURRENT_PARENT_WORK))[\s\S]*KEPT_HISTORY[\s\S]*Continue from the fork$/,
            ),
        Story.turnStarts(parent, "CURRENT_PARENT_WORK"),
        Story.projection(child, ({ contextTransfers, contextHandoffs }) => {
          assert.deepEqual(
            contextHandoffs[0]?.coveredRunOrdinals,
            canForkWhileSourceRunning ? undefined : { from: 1, to: 1 },
          );
          assert.equal(
            contextTransfers[0]?.resolution?.strategy,
            canForkWhileSourceRunning ? "native_fork" : "portable_context",
          );
        }),
      );
    },
  );

  it.effect("retries session-open failures across backoff delays before failing the run", () => {
    const scripted = Story.make({
      name: "provider-turn-start-open-retry",
      providers: { codex: { scriptOpenSession: true } },
    });
    const retryDelays = [100, 200, 400, 800].map(Duration.millis);
    const openError = Story.fail(
      Provider.openSession,
      ({ driver, providerSessionId }) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver,
          providerSessionId,
          cause: new Error("Session initialization failed"),
        }),
    );
    const thread = Thread.ref("session-open-retry");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Start my work")),
      Story.call(Provider.openSession, { threadId: thread }),
      openError,
      ...retryDelays.flatMap((delay) => [
        Story.runs(thread, ["starting"]),
        Story.advance(delay),
        Story.call(Provider.openSession, { threadId: thread }),
        openError,
      ]),
      Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
        assert.equal(runs.at(-1)?.status, "failed");
        assert.isNull(runs.at(-1)?.startedAt);
        assert.equal(attempts.at(-1)?.status, "failed");
        assert.isNull(attempts.at(-1)?.startedAt);
        assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
        assert.equal(
          turnItems.findLast((item) => item.type === "error")?.title,
          "Provider session failed to open",
        );
      }),
    );
  });

  it.effect(
    "allows an independent provider to start while a turn in the same checkout is running",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-shared-" });
        const concurrent = Story.make({
          name: "shared-checkout-start",
          providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
        });
        const first = Thread.ref("first");
        const second = Thread.ref("second");
        const { codex, claude } = concurrent.providers;
        yield* concurrent(
          Story.when(Thread.create(first, { worktreePath: cwd })),
          Story.when(Thread.send(first, "First provider")),
          Story.call(codex.startTurn, { threadId: first, text: "First provider" }),
          Story.runs(first, ["running"]),

          Story.when(
            Thread.create(second, {
              worktreePath: cwd,
              modelSelection: {
                instanceId: ProviderInstanceId.make("claude"),
                model: "claude-test",
              },
            }),
          ),
          Story.when(Thread.send(second, "Second provider")),
          Story.turnStarts(second, "Second provider", { provider: claude }),
          Story.succeed(codex.startTurn),
          Story.runs(second, ["running"]),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const scripted = Story.make({
  name: "provider-turn-start-errors",
  providers: { codex: { scriptOpenSession: true, scriptResumeThread: true } },
});
const retryDelays = [100, 200, 400, 800].map(Duration.millis);

const openError = (requiresSignIn = false) =>
  Story.fail(
    Provider.openSession,
    ({ driver, providerSessionId }) =>
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver,
        providerSessionId,
        ...(requiresSignIn ? { requiresSignIn: true } : {}),
        cause: new Error("Session initialization failed"),
      }),
  );

const assertStartupFailure = (thread: ThreadId, title: string) =>
  Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
    assert.equal(runs.at(-1)?.status, "failed");
    assert.isNull(runs.at(-1)?.startedAt);
    assert.equal(attempts.at(-1)?.status, "failed");
    assert.isNull(attempts.at(-1)?.startedAt);
    assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
    assert.equal(turnItems.findLast((item) => item.type === "error")?.title, title);
  });

describe("Regressions: Provider turn startup", () => {
  it.effect(
    "[#59997] a failed native resume restores prompts before the latest completed run",
    () => {
      const parent = Thread.ref("resume-source");
      const thread = Thread.ref("resume-older-prompts");
      return Story.make({
        name: "resume-older-prompts",
        providers: { codex: { scriptResumeThread: true } },
      })(
        Story.runningTurn(parent, "Original constraints"),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.fork(parent, thread)),
        Story.when(Thread.send(thread, "Keep the first decision")),
        Story.call(Provider.forkThread, { threadId: thread }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(thread, "Keep the first decision"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "Keep the second decision")),
        Story.turnStarts(thread, "Keep the second decision"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.emit(Provider.streamEnded(thread)),
        Story.when(Thread.send(thread, "Continue here")),
        Story.call(Provider.resumeThread, { threadId: thread }),
        Story.fail(
          Provider.resumeThread,
          ({ driver, providerThreadId }) =>
            new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver,
              providerThreadId,
              providerSessionId: ProviderSessionId.make("missing"),
            }),
        ),
        Story.turnStarts(
          thread,
          /Keep the first decision[\s\S]*Keep the second decision[\s\S]*Continue here/,
        ),
        Story.projection(thread, ({ contextHandoffs }) => {
          assert.equal(contextHandoffs.at(-1)?.strategy, "full_thread_summary");
          assert.deepEqual(contextHandoffs.at(-1)?.coveredRunOrdinals, { from: 1, to: 2 });
        }),
      );
    },
  );

  it.effect(
    "[#16367] fails immediately without retrying when opening a session requires sign-in",
    () => {
      const thread = Thread.ref("session-open-sign-in");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        openError(true),
        Story.advance("2 seconds"),
        assertStartupFailure(thread, "Provider session failed to open"),
      );
    },
  );

  it.effect("[PR #21045] does not replace a native conversation held by another client", () => {
    const thread = Thread.ref("native-in-use");
    const detail = "This conversation is open in another Codex client.";
    const held = [
      Story.call(Provider.resumeThread, {
        threadId: thread,
        nativeThreadId: `native:codex:${thread}`,
      }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterThreadInUseError({
            driver,
            providerThreadId,
            detail,
            cause: new Error("Native conversation already has a writer"),
          }),
      ),
    ];
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Establish conversation")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(thread, "Establish conversation"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.emit(Provider.streamEnded(thread)),

      Story.when(Thread.send(thread, "Continue here")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      held,
      ...retryDelays.map((delay) => [Story.advance(delay), ...held]),
      Story.runs(thread, ["completed", "failed"]),
      Story.projection(thread, ({ contextHandoffs, providerThreads, turnItems }) => {
        assert.deepEqual(
          providerThreads.map((item) => item.nativeThreadRef?.nativeId),
          [`native:codex:${thread}`],
        );
        assert.isEmpty(contextHandoffs);
        assert.equal(turnItems.findLast((item) => item.type === "error")?.failure?.message, detail);
      }),
    );
  });

  it.effect("[PR #15784] drops stale startup work after stop", () => {
    const thread = Thread.ref("stale-start-stop");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Original")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.when(Thread.stop(thread)),
      Story.projection(thread, ({ runs, providerThreads, providerTurns }) => {
        assert.equal(runs[0]?.status, "interrupted");
        assert.isNull(providerThreads[0]?.nativeThreadRef);
        assert.isEmpty(providerTurns);
      }),
    );
  });

  // Codex keeps a rejected input in its native thread, so every later turn on it fails too.
  it.effect.each([
    {
      name: "encrypted history",
      code: "invalid_encrypted_content",
      message: "Encrypted content could not be verified",
    },
    {
      name: "[#56619] audio input too long",
      code: "badRequest",
      message:
        "The audio input is too long. Please remove or replace the affected audio attachment and try again.",
    },
    {
      name: "[#61812] audio data URL too long",
      code: "other",
      message:
        '{"type":"error","status":400,"error":{"message":"Invalid \'input[6].content[2].audio_url\': string too long. Expected a string with maximum length 52428800, but got a string with length 52437814 instead.","type":"invalid_request_error","param":"input[6].content[2].audio_url","code":"string_above_max_length"}}',
    },
  ])("leaves the native thread after Codex rejects its stored input ($name)", (row) => {
    const thread = Thread.ref("rejected-native-input");
    return Story.make({ name: "rejected-native-input" })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.send(thread, "Summarize the attached recordings")),
      Story.turnStarts(thread, "Summarize the attached recordings"),
      Story.emit(Provider.turnFailed(thread, { code: row.code, message: row.message })),
      Story.runs(thread, ["completed", "failed"]),

      Story.when(Thread.send(thread, "Text only follow-up")),
      Story.turnStarts(thread, /Text only follow-up$/),
      Story.projection(thread, ({ providerThreads }) => {
        assert.match(
          providerThreads[0]?.nativeThreadRef?.nativeId ?? "",
          new RegExp(`^native:codex:${thread}:fresh-\\d+$`),
          "the follow-up must leave the native thread that holds the rejected input",
        );
      }),
    );
  });

  it.effect("[#59206] Codex does not get another thread's full message as user input", () => {
    const thread = Thread.ref("inter-thread-receiver");
    const body = `MARKER_UPDATE_BODY ${"recognizable update text ".repeat(80)}`;
    return Story.make({
      name: "inter-thread-receiver",
      providers: { codex: { prefersMessageReferences: true } },
    })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(
        Thread.send(thread, body, {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("inter-thread-sender"),
        }),
      ),
      // Codex keeps every user message verbatim across compactions, so the body must not be one.
      Story.turnStarts(
        thread,
        /^(?![\s\S]*MARKER_UPDATE_BODY)[\s\S]*t3_thread_read .*"itemId":"turn-item:message:/,
      ),
    );
  });
});

describe("Spec: Dispatch priority follows the run that started the work", () => {
  const story = Story.make({ name: "dispatch-priority" });
  const startsAt = (thread: ThreadId, dispatchPriority: ProviderAdapter.DispatchPriority) => [
    Story.call(Provider.startTurn, { threadId: thread, dispatchPriority }),
    Story.succeed(Provider.startTurn),
    Story.emit(Provider.turnRunning(thread)),
  ];
  const scheduledRun = (thread: ThreadId): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: "scheduled run",
    threadId: thread,
    build: (ctx, threadId) =>
      Effect.succeed({
        type: "message.dispatch",
        commandId: ctx.nextCommandId("scheduled"),
        threadId,
        messageId: MessageId.make("scheduled-task-message:task-1:1000:scheduled"),
        text: "Scheduled check",
        attachments: [],
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      }),
  });

  it.effect.each([
    ["an agent", "agent", "mcp", "normal"],
    ["a person", "user", "web", "high"],
  ] as const)(
    "%s answering a schedule's question after a person's prompt",
    ([, createdBy, creationSource, expected]) => {
      const thread = Thread.ref(`answer-after-prompt-${createdBy}`);
      const requestId = RuntimeRequestId.make("question-1");
      // Stamped as the WebSocket layer and the MCP tool stamp a response.
      const answer: CommandBuilder = {
        _tag: "CommandBuilder",
        label: `${createdBy} answers`,
        threadId: thread,
        build: (ctx, threadId) =>
          Effect.succeed({
            type: "runtime-request.respond",
            commandId: ctx.nextCommandId("respond"),
            threadId,
            requestId,
            answers: { choice: "yes" },
            createdBy,
            creationSource,
          }),
      };
      return story(
        Story.when(Thread.create(thread)),
        Story.when(scheduledRun(thread)),
        startsAt(thread, "normal"),
        Story.emit(Provider.userInputRequest(thread, { id: requestId, responseMode: "message" })),
        Story.emit(
          Provider.turnItem(thread, {
            id: "item:question-1",
            type: "user_input_request",
            status: "waiting",
            requestId,
            responseMode: "message",
            questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
          }),
        ),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "An unrelated question")),
        startsAt(thread, "high"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(answer),
        startsAt(thread, expected),
      );
    },
  );

  it.effect.each([
    ["a schedule's command naming its run", "schedule", true, "normal"],
    ["a person's command naming its run", "person", true, "high"],
    ["a command naming no run", "schedule", false, "normal"],
  ] as const)("%s wakes after an unrelated turn", ([, starter, named, expected]) => {
    const thread = Thread.ref(`command-wake-${starter}-${named}`);
    // How ProviderContinuationService records an adapter's command wake.
    const commandWake: CommandBuilder = {
      _tag: "CommandBuilder",
      label: "command wake",
      threadId: thread,
      build: Effect.fn("commandWake")(function* (ctx, threadId) {
        const { runs } = yield* projectionOf(ctx.orchestrator, threadId);
        const started = runs.find((run) => run.ordinal === 1);
        return {
          type: "message.dispatch" as const,
          commandId: ctx.nextCommandId("wake"),
          threadId,
          messageId: ctx.nextMessageId("wake"),
          text: "Background command finished",
          attachments: [],
          notification: {
            source: { kind: "command" as const },
            outcome: "completed" as const,
            summary: "Command finished",
            originRunId: named && started !== undefined ? started.id : null,
          },
          dispatchMode: { type: "queue_after_active" as const },
          createdBy: "agent" as const,
          creationSource: "server" as const,
        };
      }),
    };
    const schedule = [Story.when(scheduledRun(thread)), ...startsAt(thread, "normal")];
    const person = [Story.when(Thread.send(thread, "Run the build")), ...startsAt(thread, "high")];
    return story(
      Story.when(Thread.create(thread)),
      starter === "schedule" ? schedule : person,
      Story.emit(Provider.turnCompleted(thread)),
      starter === "schedule" ? person : schedule,
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(commandWake),
      startsAt(thread, expected),
    );
  });

  it.effect("a schedule's subagent waking after a person's prompt stays normal", () => {
    const thread = Thread.ref("wake-after-prompt");
    const child = Thread.ref("wake-after-prompt-child");
    // How ProviderContinuationService records an adapter's subagent wake.
    const subagentWake: CommandBuilder = {
      _tag: "CommandBuilder",
      label: "subagent wake",
      threadId: thread,
      build: (ctx, threadId) =>
        Effect.succeed({
          type: "message.dispatch",
          commandId: ctx.nextCommandId("wake"),
          threadId,
          messageId: ctx.nextMessageId("wake"),
          text: "Subagent finished",
          attachments: [],
          notification: {
            source: { kind: "subagent", childThreadId: child },
            outcome: "completed",
            summary: "Subagent finished",
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
    };
    return story(
      Story.when(Thread.create(thread)),
      Story.when(scheduledRun(thread)),
      startsAt(thread, "normal"),
      Story.emit(Provider.nativeChild(thread, { child, status: "running" })),
      Story.emit(Provider.nativeChild(thread, { child, status: "completed", result: "done" })),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.send(thread, "An unrelated question")),
      startsAt(thread, "high"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(subagentWake),
      startsAt(thread, "normal"),
    );
  });

  it.effect("a question from a schedule's follow-up stays normal after a person delegated", () => {
    const parent = Thread.ref("followup-question-parent");
    const child = Thread.ref("followup-question-child");
    const requestId = "followup-question";
    // The story harness has no DelegatedTaskQuestionReactor, so dispatch the wake it would.
    const questionWake: CommandBuilder = {
      _tag: "CommandBuilder",
      label: "delegated task question wake",
      threadId: parent,
      peerId: child,
      build: Effect.fn("questionWake")(function* (ctx, threadId, childThreadId) {
        const { runs } = yield* projectionOf(ctx.orchestrator, childThreadId);
        const taskId = runs.at(-1)?.delegatedTaskId;
        if (taskId === undefined) {
          return yield* new StepFailed({ message: `${childThreadId} has no follow-up task` });
        }
        return {
          type: "message.dispatch" as const,
          commandId: ctx.nextCommandId("question-wake"),
          threadId,
          // Orchestrator drops a question wake whose id names no pending request.
          messageId: MessageId.make(`message:delegated-task-question:${threadId}:${requestId}`),
          text: "Delegated task asked a question",
          attachments: [],
          notification: {
            source: { kind: "delegated_task" as const, taskIds: [taskId], childThreadId },
            outcome: "updated" as const,
            summary: "Delegated task has a question",
          },
          dispatchMode: { type: "queue_after_active" as const },
          createdBy: "agent" as const,
          creationSource: "server" as const,
        };
      }),
    };
    return story(
      Story.when(Thread.create(parent)),
      Story.when(Thread.send(parent, "Delegate a review")),
      startsAt(parent, "high"),
      Story.when(Thread.delegate(parent, "Review the change", { as: child })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      startsAt(parent, "high"),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(scheduledRun(parent)),
      startsAt(parent, "normal"),
      Story.when(
        Thread.send(child, "Review the new commit", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: parent,
        }),
      ),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      // A person's prompt runs last, so only the follow-up's record can make the wake normal.
      Story.when(Thread.send(parent, "An unrelated question")),
      startsAt(parent, "high"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.userInputRequest(child, { id: requestId })),
      Story.when(questionWake),
      startsAt(parent, "normal"),
      Story.projection(parent, ({ messages, subagents }) => {
        assert.lengthOf(subagents, 2);
        const source = messages.find((message) => message.id.includes(requestId))?.notification
          ?.source;
        assert.equal(source?.kind, "delegated_task");
        assert.deepEqual(source?.kind === "delegated_task" ? source.taskIds : [], [
          subagents[1]!.id,
        ]);
      }),
    );
  });
});
