import {
  RuntimeRequestId,
  type MessageId,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type { DispatchPriority } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { isManualRunMessage } from "../scheduledTasks/scheduledTaskFireKey.ts";
import type { ProjectionStoreV2Error, ProjectionStoreV2Shape } from "./ProjectionStore.ts";

type Run = Pick<
  OrchestrationV2Run,
  | "id"
  | "threadId"
  | "ordinal"
  | "userMessageId"
  | "requestedAt"
  | "manualContinuationOfRunId"
  | "restartContinuationOfRunId"
  | "usageLimitContinuationOfRunId"
>;
type Message = Pick<
  OrchestrationV2ConversationMessage,
  "id" | "createdAt" | "createdBy" | "scheduledTaskId" | "notification" | "senderThreadId"
> &
  Partial<
    Pick<
      OrchestrationV2ConversationMessage,
      "linkedSender" | "creationSource" | "delegatedCompletion"
    >
  >;
type Thread = Pick<OrchestrationV2AppThread, "id" | "lineage">;

/** The projection reads inheritance needs; `ProjectionStoreV2` provides them. */
export interface DispatchPriorityRecords {
  readonly getThreadRecords: (
    threadId: ThreadId,
    fields: ReadonlyArray<"runs">,
  ) => Effect.Effect<
    { readonly thread: Thread; readonly runs: ReadonlyArray<Run> },
    ProjectionStoreV2Error
  >;
  readonly getRun: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<Run | undefined, ProjectionStoreV2Error>;
  readonly getMessagesById: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyMap<MessageId, Message>, ProjectionStoreV2Error>;
  /** The run on the latest subagent record for these tasks, else for this child thread. */
  readonly subagentRunId: (
    threadId: ThreadId,
    task: { readonly childThreadId: ThreadId; readonly taskIds: ReadonlyArray<NodeId> },
  ) => Effect.Effect<RunId | null | undefined, ProjectionStoreV2Error>;
  /** The run whose turn raised this question, and who answered it when the server recorded that. */
  readonly answeredRequest: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<
    | {
        readonly runId: RunId | null | undefined;
        readonly respondedBy: OrchestrationV2RuntimeRequest["respondedBy"];
      }
    | undefined,
    ProjectionStoreV2Error
  >;
}

export const dispatchPriorityRecords = (
  store: ProjectionStoreV2Shape,
): DispatchPriorityRecords => ({
  getThreadRecords: (threadId, fields) => store.getThreadRecords(threadId, fields),
  getRun: store.getRun,
  getMessagesById: store.getMessagesById,
  // Each follow-up to a child adds a record for the run that sent it, so the latest one counts.
  subagentRunId: (threadId, { childThreadId, taskIds }) =>
    store
      .getThreadRecords(
        threadId,
        ["subagents"],
        taskIds.length > 0 ? { subagentIds: taskIds } : { subagentChildThreadIds: [childThreadId] },
      )
      .pipe(
        Effect.map(
          ({ subagents }) =>
            subagents
              .filter((subagent) => subagent.childThreadId === childThreadId)
              .reduce<(typeof subagents)[number] | undefined>(
                (latest, subagent) =>
                  latest === undefined ||
                  (subagent.startedAt !== null &&
                    (latest.startedAt === null ||
                      DateTime.isGreaterThanOrEqualTo(subagent.startedAt, latest.startedAt)))
                    ? subagent
                    : latest,
                undefined,
              )?.runId,
        ),
      ),
  answeredRequest: (threadId, requestId) =>
    store.getRuntimeRequest(threadId, requestId).pipe(
      Effect.flatMap((request) =>
        request === undefined
          ? Effect.undefined
          : store.getThreadRecords(threadId, ["nodes"], { nodeIds: [request.nodeId] }).pipe(
              Effect.map(({ nodes }) => ({
                runId: nodes.find((node) => node.id === request.nodeId)?.runId,
                respondedBy: request.respondedBy,
              })),
            ),
      ),
    ),
});

// Orchestrator's id for the message an answer to a message-mode question sends.
const ASYNC_ANSWER_PREFIX = "async-answer:";
const isRuntimeRequestId = Schema.is(RuntimeRequestId);
const UNTRACED_WORK_KINDS: ReadonlySet<string> = new Set([
  "command",
  "subagent",
  "background_task",
  "delegated_task",
]);

/** Where a turn's priority comes from: its own start, or the work that started it. */
type DispatchOrigin =
  | { readonly priority: DispatchPriority }
  | { readonly inheritRun: { readonly threadId: ThreadId; readonly runId: RunId } }
  /** The run the thread was on when this one was asked for. */
  | { readonly inheritThread: { readonly threadId: ThreadId; readonly asOf: DateTime.Utc } }
  /** The run a persisted record names; without one the turn is normal. */
  | {
      readonly inheritRecorded:
        | {
            readonly kind: "subagent";
            readonly childThreadId: ThreadId;
            readonly taskIds: ReadonlyArray<NodeId>;
          }
        | { readonly kind: "request"; readonly requestId: RuntimeRequestId };
    }
  /** The thread's run before this one, else the parent thread's. */
  | { readonly inheritPrevious: true };

/**
 * A person's prompt, Run now or Continue is high. Schedules, webhooks, workflow steps and
 * watch wakes are normal. Agent-started work, retries and continuations take the priority of
 * what started them. Nothing is low: T3 has no turns that run only on spare capacity.
 */
const dispatchOrigin = (run: Run, message: Message | undefined): DispatchOrigin => {
  if (run.manualContinuationOfRunId !== undefined) return { priority: "high" };
  const continued = run.restartContinuationOfRunId ?? run.usageLimitContinuationOfRunId;
  if (continued !== undefined) {
    return { inheritRun: { threadId: run.threadId, runId: continued } };
  }
  if (message === undefined) return { inheritPrevious: true };
  if (message.scheduledTaskId !== undefined) {
    return {
      priority: isManualRunMessage(message.id, message.scheduledTaskId) ? "high" : "normal",
    };
  }
  // A server-sent user message names no responder, so it is never taken for a person.
  if (message.createdBy === "user" && message.creationSource !== "server") {
    return { priority: "high" };
  }
  // A person's recorded answer is high; any other answer continues the turn that asked.
  const requestId = message.id.startsWith(ASYNC_ANSWER_PREFIX)
    ? message.id.slice(ASYNC_ANSWER_PREFIX.length)
    : undefined;
  if (requestId !== undefined && isRuntimeRequestId(requestId)) {
    return { inheritRecorded: { kind: "request", requestId } };
  }
  // Only workflow steps send as the system.
  if (message.createdBy === "system") return { priority: "normal" };
  if (message.notification?.source.kind === "monitor") return { priority: "normal" };
  // A wake or delegated result continues the run whose work produced it.
  const sourceRunId = message.delegatedCompletion?.parentRunId ?? message.notification?.sourceRunId;
  if (sourceRunId !== undefined && sourceRunId !== run.id) {
    return { inheritRun: { threadId: run.threadId, runId: sourceRunId } };
  }
  const originRunId = message.notification?.originRunId;
  if (originRunId !== undefined && originRunId !== run.id) {
    return { inheritRun: { threadId: run.threadId, runId: originRunId } };
  }
  // A subagent's wake continues the run that started that subagent.
  const source = message.notification?.source;
  if (source !== undefined && "childThreadId" in source && source.childThreadId !== undefined) {
    const taskIds = source.kind === "delegated_task" ? source.taskIds : [];
    return { inheritRecorded: { kind: "subagent", childThreadId: source.childThreadId, taskIds } };
  }
  if (message.senderThreadId !== undefined) {
    return { inheritThread: { threadId: message.senderThreadId, asOf: message.createdAt } };
  }
  // The sender is in another environment, whose runs this one cannot read.
  if (message.linkedSender !== undefined) return { priority: "normal" };
  // Background or delegated work that names no run, or several, must not borrow an unrelated
  // earlier turn's priority. The server's own notices keep following the thread.
  if (source !== undefined && UNTRACED_WORK_KINDS.has(source.kind)) return { priority: "normal" };
  return { inheritPrevious: true };
};

const MAX_HOPS = 8;

const latestRun = <R extends Run>(runs: ReadonlyArray<R>, include: (run: R) => boolean) =>
  runs.reduce<R | undefined>(
    (latest, candidate) =>
      include(candidate) && (latest === undefined || candidate.ordinal > latest.ordinal)
        ? candidate
        : latest,
    undefined,
  );
const requestedBy = (asOf: DateTime.Utc) => (candidate: Run) =>
  DateTime.isLessThanOrEqualTo(candidate.requestedAt, asOf);

/**
 * Follows inherited origins through earlier runs and sender threads. Unknown origins are normal,
 * so a missing record never raises a turn to high.
 */
export const resolveDispatchPriority = Effect.fn("DispatchPriority.resolve")(
  function* (
    store: DispatchPriorityRecords,
    start: {
      readonly thread: Thread;
      readonly runs: ReadonlyArray<Run>;
      readonly run: Run;
      readonly message: Message | undefined;
    },
  ) {
    let thread: Thread = start.thread;
    let runs = start.runs;
    let run = start.run;
    let message = start.message;
    const visited = new Set<RunId>();
    const loadThread = Effect.fn("DispatchPriority.loadThread")(function* (threadId: ThreadId) {
      const records = yield* store.getThreadRecords(threadId, ["runs"]);
      thread = records.thread;
      runs = records.runs;
    });
    const previousRun = Effect.fnUntraced(function* (current: Run) {
      if (thread.id !== current.threadId) yield* loadThread(current.threadId);
      const previous = latestRun(runs, (candidate) => candidate.ordinal < current.ordinal);
      const parentThreadId = thread.lineage.parentThreadId;
      if (previous !== undefined || parentThreadId === null) return previous;
      yield* loadThread(parentThreadId);
      return latestRun(runs, requestedBy(current.requestedAt));
    });
    const loadMessage = (target: Run) =>
      store
        .getMessagesById(target.threadId, [target.userMessageId])
        .pipe(Effect.map((messages) => messages.get(target.userMessageId)));

    for (let hop = 0; hop < MAX_HOPS; hop++) {
      if (visited.has(run.id)) break;
      visited.add(run.id);
      const origin = dispatchOrigin(run, message);
      let next: Run | undefined;
      if ("priority" in origin) return origin.priority;
      if ("inheritRun" in origin) {
        next = yield* store.getRun(origin.inheritRun.threadId, origin.inheritRun.runId);
      } else if ("inheritRecorded" in origin) {
        const recorded = origin.inheritRecorded;
        let runId: RunId | null | undefined;
        if (recorded.kind === "subagent") {
          runId = yield* store.subagentRunId(run.threadId, recorded);
        } else {
          const answered = yield* store.answeredRequest(run.threadId, recorded.requestId);
          // The server stamps a person's answer as the user; agents answer through MCP.
          if (answered?.respondedBy?.createdBy === "user") return "high" as const;
          runId = answered?.runId;
        }
        next =
          runId == null || runId === run.id ? undefined : yield* store.getRun(run.threadId, runId);
      } else if ("inheritThread" in origin) {
        const current = run;
        yield* loadThread(origin.inheritThread.threadId);
        // A thread that sends to itself means the runs before this one.
        next = latestRun(
          runs,
          (candidate) =>
            requestedBy(origin.inheritThread.asOf)(candidate) &&
            (candidate.threadId !== current.threadId || candidate.ordinal < current.ordinal),
        );
      } else {
        next = yield* previousRun(run);
      }
      if (next === undefined) break;
      run = next;
      message = yield* loadMessage(next);
    }
    return "normal" as const;
  },
  (effect) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logDebug("Dispatch priority unresolved; using normal.", { cause }).pipe(
          Effect.as("normal" as const),
        ),
      ),
    ),
);
