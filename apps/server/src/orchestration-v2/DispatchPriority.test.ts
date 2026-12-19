import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  directRunFireKey,
  scheduledTaskMessageId,
} from "../scheduledTasks/scheduledTaskFireKey.ts";
import { resolveDispatchPriority, type DispatchPriorityRecords } from "./DispatchPriority.ts";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";

type Run = Parameters<typeof resolveDispatchPriority>[1]["run"];
type Message = NonNullable<Parameters<typeof resolveDispatchPriority>[1]["message"]>;
type Thread = Parameters<typeof resolveDispatchPriority>[1]["thread"];

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 16, 0, minute));
const taskId = ScheduledTaskId.make("scheduled-task:command:task-1");

interface Fixture {
  readonly thread: Thread;
  readonly runs: Array<Run>;
  readonly messages: Map<MessageId, Message>;
  // Child thread or question id → the run that started it.
  readonly startedBy: Map<string, RunId>;
}

const world = () => {
  const threads = new Map<ThreadId, Fixture>();
  const thread = (id: string, parentThreadId: string | null = null) => {
    const threadId = ThreadId.make(id);
    const fixture: Fixture = {
      thread: {
        id: threadId,
        lineage: {
          parentThreadId: parentThreadId === null ? null : ThreadId.make(parentThreadId),
          relationshipToParent: parentThreadId === null ? null : "subagent",
          rootThreadId: threadId,
        } satisfies OrchestrationV2AppThread["lineage"],
      },
      runs: [],
      messages: new Map(),
      startedBy: new Map(),
    };
    threads.set(threadId, fixture);
    return fixture;
  };
  const addRun = (
    fixture: Fixture,
    minute: number,
    message: Partial<Message> & Pick<Message, "createdBy">,
    run: Partial<Pick<OrchestrationV2Run, keyof Run>> = {},
  ) => {
    const ordinal = fixture.runs.length + 1;
    const id = message.id ?? MessageId.make(`${fixture.thread.id}:message:${ordinal}`);
    const created: Message = {
      notification: undefined,
      scheduledTaskId: undefined,
      senderThreadId: undefined,
      ...message,
      id,
      createdAt: at(minute),
    };
    const added: Run = {
      id: RunId.make(`${fixture.thread.id}:run:${ordinal}`),
      threadId: fixture.thread.id,
      ordinal,
      userMessageId: id,
      requestedAt: at(minute),
      manualContinuationOfRunId: undefined,
      restartContinuationOfRunId: undefined,
      usageLimitContinuationOfRunId: undefined,
      ...run,
    };
    fixture.runs.push(added);
    fixture.messages.set(id, created);
    return added;
  };
  const records: DispatchPriorityRecords = {
    getThreadRecords: (threadId) =>
      Effect.suspend(() => {
        const fixture = threads.get(threadId);
        return fixture === undefined
          ? Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }))
          : Effect.succeed({ thread: fixture.thread, runs: fixture.runs });
      }),
    getRun: (threadId, runId) =>
      Effect.sync(() => threads.get(threadId)?.runs.find((candidate) => candidate.id === runId)),
    getMessagesById: (threadId, ids) =>
      Effect.sync(
        () =>
          new Map(
            ids.flatMap((id) => {
              const message = threads.get(threadId)?.messages.get(id);
              return message === undefined ? [] : [[id, message] as const];
            }),
          ),
      ),
    subagentRunId: (threadId, { childThreadId, taskIds }) =>
      Effect.sync(() => threads.get(threadId)?.startedBy.get(taskIds[0] ?? childThreadId)),
    requestRunId: (threadId, requestId) =>
      Effect.sync(() => threads.get(threadId)?.startedBy.get(requestId)),
  };
  const priorityOf = (fixture: Fixture, run: Run) =>
    resolveDispatchPriority(records, {
      thread: fixture.thread,
      runs: fixture.runs,
      run,
      message: fixture.messages.get(run.userMessageId),
    });
  return { thread, addRun, priorityOf };
};

const scheduledMessage = (trigger: "scheduled" | "manual" | "agent") => ({
  createdBy: "user" as const,
  scheduledTaskId: taskId,
  id: MessageId.make(scheduledTaskMessageId(directRunFireKey(taskId, 1_000, trigger))),
});

describe("resolveDispatchPriority", () => {
  it.effect("classifies how each turn was started", () =>
    Effect.gen(function* () {
      const { thread, addRun, priorityOf } = world();
      const monitor: OrchestrationV2ConversationMessage["notification"] = {
        source: { kind: "monitor" },
        outcome: "completed",
        summary: "Checks passed",
      };
      const cases: ReadonlyArray<
        readonly [string, Partial<Message> & Pick<Message, "createdBy">, "high" | "normal"]
      > = [
        ["a person's prompt", { createdBy: "user" }, "high"],
        ["Run now", scheduledMessage("manual"), "high"],
        ["a schedule", scheduledMessage("scheduled"), "normal"],
        ["an agent's run of a task", scheduledMessage("agent"), "normal"],
        [
          "a webhook",
          {
            createdBy: "user",
            scheduledTaskId: taskId,
            id: MessageId.make(scheduledTaskMessageId(`${taskId}:webhook:1000:manual`)),
          },
          "normal",
        ],
        ["a workflow step", { createdBy: "system" }, "normal"],
        ["a watch wake", { createdBy: "agent", notification: monitor }, "normal"],
      ];
      for (const [name, message, expected] of cases) {
        const fixture = thread(`thread:${name}`);
        assert.strictEqual(yield* priorityOf(fixture, addRun(fixture, 1, message)), expected, name);
      }
    }),
  );

  it.effect("gives agent work, retries and continuations the priority that started them", () =>
    Effect.gen(function* () {
      const { thread, addRun, priorityOf } = world();
      const parent = thread("parent");
      addRun(parent, 1, scheduledMessage("scheduled"));
      addRun(parent, 5, { createdBy: "user" });
      const child = thread("child", "parent");
      const childRun = addRun(child, 6, {
        createdBy: "agent",
        senderThreadId: parent.thread.id,
      });
      // The child was asked for during the human run, not the earlier scheduled one.
      assert.strictEqual(yield* priorityOf(child, childRun), "high");

      const grandchild = thread("grandchild", "child");
      const grandchildRun = addRun(grandchild, 7, {
        createdBy: "agent",
        senderThreadId: child.thread.id,
      });
      assert.strictEqual(yield* priorityOf(grandchild, grandchildRun), "high");

      const scheduled = thread("scheduled");
      const first = addRun(scheduled, 1, scheduledMessage("scheduled"));
      const retry = addRun(
        scheduled,
        2,
        { createdBy: "agent" },
        { usageLimitContinuationOfRunId: first.id },
      );
      assert.strictEqual(yield* priorityOf(scheduled, retry), "normal");
      addRun(scheduled, 3, { createdBy: "user" });
      // The scheduled run's background work finishes after a person's prompt.
      const wake = addRun(scheduled, 4, {
        createdBy: "agent",
        notification: {
          source: { kind: "command" },
          sourceRunId: first.id,
          outcome: "completed",
          summary: "Command finished",
        },
      });
      assert.strictEqual(yield* priorityOf(scheduled, wake), "normal");
      // The server sends any answer to a question as the user, including an agent's.
      const answer = addRun(scheduled, 5, { createdBy: "user", creationSource: "server" });
      assert.strictEqual(yield* priorityOf(scheduled, answer), "normal");
      const resumed = addRun(
        scheduled,
        6,
        { createdBy: "agent" },
        { manualContinuationOfRunId: first.id },
      );
      assert.strictEqual(yield* priorityOf(scheduled, resumed), "high");

      const handoff = thread("handoff");
      addRun(handoff, 1, { createdBy: "user" });
      const moved = addRun(handoff, 2, { createdBy: "agent", senderThreadId: handoff.thread.id });
      assert.strictEqual(yield* priorityOf(handoff, moved), "high");
      const compaction = addRun(handoff, 3, { createdBy: "agent" });
      assert.strictEqual(yield* priorityOf(handoff, compaction), "high");
    }),
  );

  it.effect("follows a wake or answer to the run that started its work, not the latest run", () =>
    Effect.gen(function* () {
      const { thread, addRun, priorityOf } = world();
      const answer = (requestId: string, stamp: Partial<Message> = {}) => ({
        createdBy: "user" as const,
        creationSource: "server" as const,
        id: MessageId.make(`async-answer:${requestId}`),
        ...stamp,
      });
      const subagentWake = (childThreadId: string) => ({
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        notification: {
          source: { kind: "subagent" as const, childThreadId: ThreadId.make(childThreadId) },
          outcome: "completed" as const,
          summary: "Subagent finished",
        },
      });

      // A schedule asks; the answer carries a person's stamp once the server records responders.
      const automated = thread("automated");
      automated.startedBy.set("question-1", addRun(automated, 1, scheduledMessage("scheduled")).id);
      assert.strictEqual(
        yield* priorityOf(
          automated,
          addRun(automated, 2, answer("question-1", { creationSource: "web" })),
        ),
        "high",
      );
      // An agent's answer, stamped as the agent, still continues the schedule that asked.
      assert.strictEqual(
        yield* priorityOf(
          automated,
          addRun(automated, 3, answer("question-1", { createdBy: "agent", creationSource: "mcp" })),
        ),
        "normal",
      );

      // A person's subagent wakes up after a schedule ran.
      const human = thread("human");
      const prompted = addRun(human, 1, { createdBy: "user", creationSource: "web" });
      human.startedBy.set("child-of-person", prompted.id);
      addRun(human, 2, scheduledMessage("scheduled"));
      assert.strictEqual(
        yield* priorityOf(human, addRun(human, 3, subagentWake("child-of-person"))),
        "high",
      );
      // No record names the run, so it falls back to the previous run.
      assert.strictEqual(
        yield* priorityOf(human, addRun(human, 4, subagentWake("unknown-child"))),
        "high",
      );
    }),
  );

  it.effect("treats an origin it cannot read as normal, never high", () =>
    Effect.gen(function* () {
      const { thread, addRun, priorityOf } = world();
      const orphan = thread("orphan");
      const missingSender = addRun(orphan, 1, {
        createdBy: "agent",
        senderThreadId: ThreadId.make("deleted"),
      });
      assert.strictEqual(yield* priorityOf(orphan, missingSender), "normal");
      const firstAgentRun = thread("first-agent-run");
      assert.strictEqual(
        yield* priorityOf(firstAgentRun, addRun(firstAgentRun, 1, { createdBy: "agent" })),
        "normal",
      );
    }),
  );
});
